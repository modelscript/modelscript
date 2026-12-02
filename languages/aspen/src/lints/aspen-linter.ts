// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/aspen — Pre-Flight Process Flowsheet Linter (Codes M8101–M8115).
 */

import { AspenErrorCode } from "../errors.js";
import { KNOWN_COMPONENTS } from "../solvers/flash-solver.js";
import type { AspenDeck, SourceLocation } from "../types.js";

export interface AspenDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  loc: SourceLocation;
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

const KNOWN_COMPONENT_KEYS = (() => {
  const keys = new Set<string>();
  for (const [k, v] of Object.entries(KNOWN_COMPONENTS)) {
    keys.add(k.toUpperCase());
    keys.add(v.formula.toUpperCase());
    keys.add(v.name.toUpperCase());
  }
  return keys;
})();

const DEFAULT_LOC: SourceLocation = {
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 2,
  startOffset: 0,
  endOffset: 1,
};

function ensureNonEmptyLoc(loc?: SourceLocation): SourceLocation {
  if (!loc) return DEFAULT_LOC;
  const startLine = Math.max(1, loc.startLine);
  const startColumn = Math.max(1, loc.startColumn);
  const endLine = Math.max(startLine, loc.endLine);
  const endColumn = endLine > startLine ? Math.max(1, loc.endColumn) : Math.max(startColumn + 1, loc.endColumn);
  const startOffset = Math.max(0, loc.startOffset);
  const endOffset = Math.max(startOffset + 1, loc.endOffset);
  return { startLine, startColumn, endLine, endColumn, startOffset, endOffset };
}

export function lintAspen(deck: AspenDeck): AspenDiagnostic[] {
  const diagnostics: AspenDiagnostic[] = [];
  const pushDiag = (
    entry: { code: string; rule: string; severity: "error" | "warning" | "info" },
    message: string,
    loc?: SourceLocation,
  ) => {
    diagnostics.push({
      code: entry.code,
      rule: entry.rule,
      severity: entry.severity,
      message,
      loc: ensureNonEmptyLoc(loc),
    });
  };

  // 0a. M8107: Duplicate component IDs in COMPONENTS
  if (deck.duplicateComponents) {
    for (const dup of deck.duplicateComponents) {
      const firstLoc = deck.components.get(dup.id)?.loc;
      diagnostics.push({
        code: AspenErrorCode.DUPLICATE_COMPONENT_ID.code,
        rule: AspenErrorCode.DUPLICATE_COMPONENT_ID.rule,
        severity: AspenErrorCode.DUPLICATE_COMPONENT_ID.severity,
        message: AspenErrorCode.DUPLICATE_COMPONENT_ID.message(dup.id),
        loc: dup.loc,
        ...(firstLoc
          ? {
              relatedInformation: [
                {
                  message: `Previous component '${dup.id}' declared here.`,
                  startOffset: firstLoc.startOffset,
                  endOffset: firstLoc.endOffset,
                  line: firstLoc.startLine,
                  col: firstLoc.startColumn,
                  endLine: firstLoc.endLine,
                  endCol: firstLoc.endColumn,
                },
              ],
            }
          : {}),
      });
    }
  }

  // 0b. M8103: Component critical properties check against EOS / property method
  const propMethod = deck.propertyMethod ?? "IDEAL";
  for (const [compId, comp] of deck.components) {
    const idKnown = KNOWN_COMPONENT_KEYS.has(compId.toUpperCase());
    const formulaKnown = comp.formula ? KNOWN_COMPONENT_KEYS.has(comp.formula.toUpperCase()) : false;
    const nameKnown = comp.name ? KNOWN_COMPONENT_KEYS.has(comp.name.toUpperCase()) : false;
    if (!idKnown && !formulaKnown && !nameKnown) {
      diagnostics.push({
        code: AspenErrorCode.INVALID_EOS_PARAMETER.code,
        rule: AspenErrorCode.INVALID_EOS_PARAMETER.rule,
        severity: AspenErrorCode.INVALID_EOS_PARAMETER.severity,
        message: AspenErrorCode.INVALID_EOS_PARAMETER.message(compId, propMethod),
        loc: comp.loc,
      });
    }
  }

  // Track producing streams and consuming streams
  const producedStreams = new Set<string>();
  const flowsheetBlocks = new Set<string>();

  for (const entry of deck.flowsheet) {
    flowsheetBlocks.add(entry.blockId);
    for (const outStream of entry.outlets) {
      producedStreams.add(outStream);
    }
  }

  // 1. Check duplicate block declarations in FLOWSHEET
  const seenFlowsheetBlocks = new Map<string, SourceLocation>();
  for (const entry of deck.flowsheet) {
    const prevLoc = seenFlowsheetBlocks.get(entry.blockId);
    if (prevLoc) {
      diagnostics.push({
        code: AspenErrorCode.DUPLICATE_BLOCK_ID.code,
        rule: AspenErrorCode.DUPLICATE_BLOCK_ID.rule,
        severity: AspenErrorCode.DUPLICATE_BLOCK_ID.severity,
        message: AspenErrorCode.DUPLICATE_BLOCK_ID.message(entry.blockId),
        loc: entry.loc,
        relatedInformation: [
          {
            message: `Previous flowsheet block '${entry.blockId}' declared here.`,
            startOffset: prevLoc.startOffset,
            endOffset: prevLoc.endOffset,
            line: prevLoc.startLine,
            col: prevLoc.startColumn,
            endLine: prevLoc.endLine,
            endCol: prevLoc.endColumn,
          },
        ],
      });
    } else {
      seenFlowsheetBlocks.set(entry.blockId, entry.loc);
    }
  }

  // 2. M8101: Unconnected stream port check
  for (const entry of deck.flowsheet) {
    for (const inStream of entry.inlets) {
      const isProducedByBlock = producedStreams.has(inStream);
      const isExternalFeed = deck.streams.has(inStream);
      if (!isProducedByBlock && !isExternalFeed) {
        diagnostics.push({
          code: AspenErrorCode.UNCONNECTED_STREAM_PORT.code,
          rule: AspenErrorCode.UNCONNECTED_STREAM_PORT.rule,
          severity: AspenErrorCode.UNCONNECTED_STREAM_PORT.severity,
          message: AspenErrorCode.UNCONNECTED_STREAM_PORT.message(inStream, entry.blockId),
          loc: entry.loc,
        });
      }
    }
  }

  // 3. M8102: Tear stream / cycle detection in flowsheet
  // Build directed graph of blocks
  const blockOutlets = new Map<string, string[]>();
  const streamProducers = new Map<string, string>();
  for (const entry of deck.flowsheet) {
    blockOutlets.set(entry.blockId, entry.outlets);
    for (const out of entry.outlets) {
      streamProducers.set(out, entry.blockId);
    }
  }

  const adj = new Map<string, string[]>();
  for (const entry of deck.flowsheet) {
    const neighbors: string[] = [];
    for (const inStream of entry.inlets) {
      const producer = streamProducers.get(inStream);
      if (producer && producer !== entry.blockId) {
        neighbors.push(producer);
      }
    }
    adj.set(entry.blockId, neighbors);
  }

  // Detect simple cycles without explicit TEAR parameter
  const visited = new Set<string>();
  const recStack = new Set<string>();

  function checkCycle(node: string): boolean {
    visited.add(node);
    recStack.add(node);

    const neighbors = adj.get(node) ?? [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        if (checkCycle(neighbor)) return true;
      } else if (recStack.has(neighbor)) {
        const blk = deck.blocks.get(neighbor);
        const hasTear = blk?.params["TEAR"] != null;
        if (!hasTear) {
          const fsLoc =
            deck.flowsheet.find((f) => f.blockId === neighbor)?.loc ??
            deck.flowsheet.find((f) => f.blockId === node)?.loc;
          pushDiag(
            AspenErrorCode.TEAR_STREAM_UNCONVERGED,
            AspenErrorCode.TEAR_STREAM_UNCONVERGED.message(neighbor),
            blk?.loc ?? fsLoc ?? deck.loc,
          );
          return true;
        }
      }
    }

    recStack.delete(node);
    return false;
  }

  for (const blk of deck.flowsheet.map((f) => f.blockId)) {
    if (!visited.has(blk)) {
      checkCycle(blk);
    }
  }

  // 4. Stream diagnostics: M8104, M8108, M8112, M8113
  for (const [sId, stream] of deck.streams) {
    // Temperature check (Celsius < -273.15 or Kelvin < 0)
    if (stream.temperature != null) {
      const isKelvin = deck.units === "SI";
      const minTemp = isKelvin ? 0.0 : -273.15;
      if (stream.temperature < minTemp) {
        diagnostics.push({
          code: AspenErrorCode.STREAM_TEMPERATURE_NEGATIVE.code,
          rule: AspenErrorCode.STREAM_TEMPERATURE_NEGATIVE.rule,
          severity: AspenErrorCode.STREAM_TEMPERATURE_NEGATIVE.severity,
          message: AspenErrorCode.STREAM_TEMPERATURE_NEGATIVE.message(sId, stream.temperature),
          loc: stream.loc,
        });
      }
    }

    // Pressure check
    if (stream.pressure != null && stream.pressure <= 0) {
      diagnostics.push({
        code: AspenErrorCode.STREAM_PRESSURE_NEGATIVE.code,
        rule: AspenErrorCode.STREAM_PRESSURE_NEGATIVE.rule,
        severity: AspenErrorCode.STREAM_PRESSURE_NEGATIVE.severity,
        message: AspenErrorCode.STREAM_PRESSURE_NEGATIVE.message(sId, stream.pressure),
        loc: stream.loc,
      });
    }

    // Mole fractions check
    if (stream.moleFractions.size > 0) {
      let sum = 0.0;
      for (const [cId, frac] of stream.moleFractions) {
        if (frac < 0.0) {
          diagnostics.push({
            code: AspenErrorCode.NEGATIVE_COMPONENT_FRACTION.code,
            rule: AspenErrorCode.NEGATIVE_COMPONENT_FRACTION.rule,
            severity: AspenErrorCode.NEGATIVE_COMPONENT_FRACTION.severity,
            message: AspenErrorCode.NEGATIVE_COMPONENT_FRACTION.message(sId, cId, frac),
            loc: stream.loc,
          });
        }
        sum += frac;
      }

      if (Math.abs(sum - 1.0) > 0.01) {
        diagnostics.push({
          code: AspenErrorCode.FRACTIONS_SUM_INVALID.code,
          rule: AspenErrorCode.FRACTIONS_SUM_INVALID.rule,
          severity: AspenErrorCode.FRACTIONS_SUM_INVALID.severity,
          message: AspenErrorCode.FRACTIONS_SUM_INVALID.message(sId, sum),
          loc: stream.loc,
        });
      }
    }
  }

  // 5. Block diagnostics: M8105, M8109, M8110, M8111, M8114, M8115
  for (const [bId, block] of deck.blocks) {
    // Check if block is present in FLOWSHEET
    if (!flowsheetBlocks.has(bId)) {
      diagnostics.push({
        code: AspenErrorCode.MISSING_FLOWSHEET_ENTRY.code,
        rule: AspenErrorCode.MISSING_FLOWSHEET_ENTRY.rule,
        severity: AspenErrorCode.MISSING_FLOWSHEET_ENTRY.severity,
        message: AspenErrorCode.MISSING_FLOWSHEET_ENTRY.message(bId),
        loc: block.loc,
        tags: ["unnecessary"],
      });
    }

    if (block.type === "RADFRAC") {
      const nStages = block.nStages ?? 10;
      if (nStages < 2) {
        diagnostics.push({
          code: AspenErrorCode.RADFRAC_STAGES_TOO_FEW.code,
          rule: AspenErrorCode.RADFRAC_STAGES_TOO_FEW.rule,
          severity: AspenErrorCode.RADFRAC_STAGES_TOO_FEW.severity,
          message: AspenErrorCode.RADFRAC_STAGES_TOO_FEW.message(bId, nStages),
          loc: block.loc,
        });
      }

      // Check feed stages
      if (block.feedStages) {
        for (const feed of block.feedStages) {
          if (feed.stage < 1 || feed.stage > nStages) {
            diagnostics.push({
              code: AspenErrorCode.FEED_STAGE_OUT_OF_RANGE.code,
              rule: AspenErrorCode.FEED_STAGE_OUT_OF_RANGE.rule,
              severity: AspenErrorCode.FEED_STAGE_OUT_OF_RANGE.severity,
              message: AspenErrorCode.FEED_STAGE_OUT_OF_RANGE.message(bId, feed.stage, nStages),
              loc: block.loc,
            });
          }
        }
      }

      // Check product stages
      if (block.products) {
        for (const prod of block.products) {
          if (prod.stage < 1 || prod.stage > nStages) {
            diagnostics.push({
              code: AspenErrorCode.PRODUCT_STAGE_OUT_OF_RANGE.code,
              rule: AspenErrorCode.PRODUCT_STAGE_OUT_OF_RANGE.rule,
              severity: AspenErrorCode.PRODUCT_STAGE_OUT_OF_RANGE.severity,
              message: AspenErrorCode.PRODUCT_STAGE_OUT_OF_RANGE.message(bId, prod.stage, nStages),
              loc: block.loc,
            });
          }
        }
      }

      // Check reflux ratio
      if (block.colSpecs && block.colSpecs["RR"] != null) {
        const rr = block.colSpecs["RR"];
        if (rr < 0.0) {
          diagnostics.push({
            code: AspenErrorCode.REFLUX_RATIO_NEGATIVE.code,
            rule: AspenErrorCode.REFLUX_RATIO_NEGATIVE.rule,
            severity: AspenErrorCode.REFLUX_RATIO_NEGATIVE.severity,
            message: AspenErrorCode.REFLUX_RATIO_NEGATIVE.message(bId, rr),
            loc: block.loc,
          });
        }
      }

      // Check reboiler heat deficit
      if (block.params["DUTY"] != null) {
        const duty = Number(block.params["DUTY"]);
        if (duty <= 0.0) {
          diagnostics.push({
            code: AspenErrorCode.COLUMN_REBOILER_HEAT_DEFICIT.code,
            rule: AspenErrorCode.COLUMN_REBOILER_HEAT_DEFICIT.rule,
            severity: AspenErrorCode.COLUMN_REBOILER_HEAT_DEFICIT.severity,
            message: AspenErrorCode.COLUMN_REBOILER_HEAT_DEFICIT.message(bId),
            loc: block.loc,
          });
        }
      }
    }

    const fsEntry = deck.flowsheet.find((f) => f.blockId === bId);

    // M8116: Mixer mass balance deficit
    if (block.type === "MIXER") {
      let hasDeficit = false;
      if (block.params["INLET_FLOW"] != null && block.params["OUTLET_FLOW"] != null) {
        if (Math.abs(Number(block.params["INLET_FLOW"]) - Number(block.params["OUTLET_FLOW"])) > 1e-3) {
          hasDeficit = true;
        }
      } else if (fsEntry && fsEntry.inlets.length > 0 && fsEntry.outlets.length > 0) {
        const inStreams = fsEntry.inlets.map((s) => deck.streams.get(s)).filter((s) => s !== undefined);
        const outStreams = fsEntry.outlets.map((s) => deck.streams.get(s)).filter((s) => s !== undefined);
        if (inStreams.length === fsEntry.inlets.length && outStreams.length === fsEntry.outlets.length) {
          const allHaveMass = inStreams.every((s) => s.massFlow != null) && outStreams.every((s) => s.massFlow != null);
          const allHaveMole = inStreams.every((s) => s.moleFlow != null) && outStreams.every((s) => s.moleFlow != null);
          if (allHaveMass) {
            const inMass = inStreams.reduce((acc, s) => acc + (s.massFlow ?? 0), 0);
            const outMass = outStreams.reduce((acc, s) => acc + (s.massFlow ?? 0), 0);
            if (Math.abs(inMass - outMass) > 1e-3) hasDeficit = true;
          } else if (allHaveMole) {
            const inMole = inStreams.reduce((acc, s) => acc + (s.moleFlow ?? 0), 0);
            const outMole = outStreams.reduce((acc, s) => acc + (s.moleFlow ?? 0), 0);
            if (Math.abs(inMole - outMole) > 1e-3) hasDeficit = true;
          }
        }
      }
      if (hasDeficit) {
        diagnostics.push({
          code: AspenErrorCode.MIXER_MASS_BALANCE_DEFICIT.code,
          rule: AspenErrorCode.MIXER_MASS_BALANCE_DEFICIT.rule,
          severity: AspenErrorCode.MIXER_MASS_BALANCE_DEFICIT.severity,
          message: AspenErrorCode.MIXER_MASS_BALANCE_DEFICIT.message(bId),
          loc: block.loc,
        });
      }
    }

    // M8117: Heat exchanger temperature cross
    if (block.type === "HEATX" || block.type === "HEATER") {
      let hasTempCross = false;
      if (block.params["T_COLD_OUT"] != null && block.params["T_HOT_IN"] != null) {
        if (Number(block.params["T_COLD_OUT"]) > Number(block.params["T_HOT_IN"])) {
          hasTempCross = true;
        }
      } else if (fsEntry && fsEntry.inlets.length > 0 && fsEntry.outlets.length > 0) {
        const inTemps = fsEntry.inlets
          .map((s) => deck.streams.get(s)?.temperature)
          .filter((t): t is number => t != null);
        const outTemps = fsEntry.outlets
          .map((s) => deck.streams.get(s)?.temperature)
          .filter((t): t is number => t != null);
        if (inTemps.length > 0 && outTemps.length > 0) {
          const maxInTemp = Math.max(...inTemps);
          const maxOutTemp = Math.max(...outTemps);
          if (maxOutTemp > maxInTemp) {
            hasTempCross = true;
          }
        } else if (block.type === "HEATX" && inTemps.length > 0 && block.params["TEMP"] != null) {
          if (Number(block.params["TEMP"]) > Math.max(...inTemps)) {
            hasTempCross = true;
          }
        }
      }
      if (hasTempCross) {
        diagnostics.push({
          code: AspenErrorCode.HEAT_EXCHANGER_TEMPERATURE_CROSS.code,
          rule: AspenErrorCode.HEAT_EXCHANGER_TEMPERATURE_CROSS.rule,
          severity: AspenErrorCode.HEAT_EXCHANGER_TEMPERATURE_CROSS.severity,
          message: AspenErrorCode.HEAT_EXCHANGER_TEMPERATURE_CROSS.message(bId),
          loc: block.loc,
        });
      }
    }

    // M8118: Compressor pressure ratio sub-unity
    if (block.type === "COMPR") {
      let isSubUnity = false;
      if (block.params["PRATIO"] != null && Number(block.params["PRATIO"]) < 1.0) {
        isSubUnity = true;
      } else if (fsEntry) {
        const inPressures = fsEntry.inlets
          .map((s) => deck.streams.get(s)?.pressure)
          .filter((p): p is number => p != null);
        const outPressures = fsEntry.outlets
          .map((s) => deck.streams.get(s)?.pressure)
          .filter((p): p is number => p != null);
        if (block.params["PRES"] != null && inPressures.length > 0) {
          if (Number(block.params["PRES"]) < Math.max(...inPressures)) {
            isSubUnity = true;
          }
        } else if (inPressures.length > 0 && outPressures.length > 0) {
          if (Math.min(...outPressures) < Math.max(...inPressures)) {
            isSubUnity = true;
          }
        }
      }
      if (isSubUnity) {
        diagnostics.push({
          code: AspenErrorCode.COMPRESSOR_PRESSURE_RATIO_SUBUNITY.code,
          rule: AspenErrorCode.COMPRESSOR_PRESSURE_RATIO_SUBUNITY.rule,
          severity: AspenErrorCode.COMPRESSOR_PRESSURE_RATIO_SUBUNITY.severity,
          message: AspenErrorCode.COMPRESSOR_PRESSURE_RATIO_SUBUNITY.message(bId),
          loc: block.loc,
        });
      }
    }
  }

  return diagnostics.map((d) => ({ ...d, loc: ensureNonEmptyLoc(d.loc) }));
}
