// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Semantic Linter for `@modelscript/lef-def` (LEFDEF1001–LEFDEF4001).
 */

import { LefDefErrorCode, type LefDefDiagnosticSeverity } from "../errors.js";
import { parseLefDef } from "../parser/index.js";
import type { LefDefProgram, LefDefSeverity, LefDefSpan } from "../types.js";

export { LefDefErrorCode, type LefDefDiagnosticSeverity };

export interface LefDefDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: LefDefSeverity;
  message: string;
  span: LefDefSpan;
}

function makeDiag(
  entry: { code: number; id: string; rule: string; severity: LefDefDiagnosticSeverity },
  message: string,
  span: LefDefSpan,
): LefDefDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    span,
  };
}

const DEFAULT_SPAN: LefDefSpan = { startOffset: 0, endOffset: 0, line: 1, col: 1 };

/**
 * Runs syntactic and physical/semantic validation checks on Cadence LEF/DEF
 * source text or a parsed {@link LefDefProgram}.
 */
export function lintLefDef(textOrProgram: string | LefDefProgram): LefDefDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseLefDef(textOrProgram) : textOrProgram;
  const diagnostics: LefDefDiagnostic[] = program.parseDiagnostics.map((d) => ({ ...d }));

  // 1. Check duplicate LEF declarations & geometry rules
  const layerNames = new Set<string>();
  for (const layer of program.layers) {
    if (layerNames.has(layer.name)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.DUPLICATE_SYMBOL,
          LefDefErrorCode.DUPLICATE_SYMBOL.message("LAYER", layer.name),
          layer.span,
        ),
      );
    } else {
      layerNames.add(layer.name);
    }

    if (layer.width !== undefined && layer.width <= 0) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(layer.name, `WIDTH must be positive (got ${layer.width})`),
          layer.span,
        ),
      );
    }
    if (layer.pitch !== undefined && layer.pitch <= 0) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(layer.name, `PITCH must be positive (got ${layer.pitch})`),
          layer.span,
        ),
      );
    }
    if (layer.spacing !== undefined && layer.spacing < 0) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(layer.name, `SPACING cannot be negative (got ${layer.spacing})`),
          layer.span,
        ),
      );
    }
    if (layer.pitch !== undefined && layer.width !== undefined && layer.pitch < layer.width) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(
            layer.name,
            `routing PITCH (${layer.pitch}) cannot be smaller than WIDTH (${layer.width})`,
          ),
          layer.span,
        ),
      );
    }
  }

  const viaNames = new Set<string>();
  for (const via of program.vias) {
    if (viaNames.has(via.name)) {
      diagnostics.push(
        makeDiag(LefDefErrorCode.DUPLICATE_SYMBOL, LefDefErrorCode.DUPLICATE_SYMBOL.message("VIA", via.name), via.span),
      );
    } else {
      viaNames.add(via.name);
    }
  }

  const siteNames = new Set<string>();
  for (const site of program.sites) {
    if (siteNames.has(site.name)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.DUPLICATE_SYMBOL,
          LefDefErrorCode.DUPLICATE_SYMBOL.message("SITE", site.name),
          site.span,
        ),
      );
    } else {
      siteNames.add(site.name);
    }
    if (site.size !== undefined && (site.size.width <= 0 || site.size.height <= 0)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(
            site.name,
            `SITE SIZE must have positive dimensions (got ${site.size.width} x ${site.size.height})`,
          ),
          site.span,
        ),
      );
    }
  }

  const macroNames = new Set<string>();
  for (const macro of program.macros) {
    if (macroNames.has(macro.name)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.DUPLICATE_SYMBOL,
          LefDefErrorCode.DUPLICATE_SYMBOL.message("MACRO", macro.name),
          macro.span,
        ),
      );
    } else {
      macroNames.add(macro.name);
    }

    if (macro.size !== undefined && (macro.size.width <= 0 || macro.size.height <= 0)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message(
            macro.name,
            `MACRO SIZE must have positive dimensions (got ${macro.size.width} x ${macro.size.height})`,
          ),
          macro.span,
        ),
      );
    }

    const pinNames = new Set<string>();
    for (const pin of macro.pins) {
      if (pinNames.has(pin.name)) {
        diagnostics.push(
          makeDiag(
            LefDefErrorCode.DUPLICATE_SYMBOL,
            LefDefErrorCode.DUPLICATE_SYMBOL.message("PIN", `${macro.name}.${pin.name}`),
            pin.span,
          ),
        );
      } else {
        pinNames.add(pin.name);
      }

      if (layerNames.size > 0) {
        for (const port of pin.ports) {
          if (port.layer !== undefined && !layerNames.has(port.layer)) {
            diagnostics.push(
              makeDiag(
                LefDefErrorCode.UNDEFINED_SYMBOL,
                LefDefErrorCode.UNDEFINED_SYMBOL.message("LAYER", port.layer, `PIN '${macro.name}.${pin.name}'`),
                port.span,
              ),
            );
          }
        }
      }
    }

    if (layerNames.size > 0) {
      for (const obs of macro.obs) {
        for (const port of obs.ports) {
          if (port.layer !== undefined && !layerNames.has(port.layer)) {
            diagnostics.push(
              makeDiag(
                LefDefErrorCode.UNDEFINED_SYMBOL,
                LefDefErrorCode.UNDEFINED_SYMBOL.message("LAYER", port.layer, `OBS in MACRO '${macro.name}'`),
                port.span,
              ),
            );
          }
        }
      }
    }
  }

  // 2. Check DEF DIEAREA geometry
  if (program.dieArea !== undefined) {
    const pts = program.dieArea;
    const span = program.dieAreaSpan ?? DEFAULT_SPAN;
    if (pts.length < 2) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.INVALID_GEOMETRY,
          LefDefErrorCode.INVALID_GEOMETRY.message("DIEAREA", "expected at least 2 bounding points"),
          span,
        ),
      );
    } else {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const pt of pts) {
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      if (maxX - minX <= 0 || maxY - minY <= 0) {
        diagnostics.push(
          makeDiag(
            LefDefErrorCode.INVALID_GEOMETRY,
            LefDefErrorCode.INVALID_GEOMETRY.message(
              "DIEAREA",
              `bounding box must have positive width and height (got ${maxX - minX} x ${maxY - minY})`,
            ),
            span,
          ),
        );
      }
    }
  }

  // 3. Check DEF COMPONENTS, PINS, NETS duplicates, counts, and connectivity
  const compNames = new Set<string>();
  for (const comp of program.components) {
    if (compNames.has(comp.instanceName)) {
      diagnostics.push(
        makeDiag(
          LefDefErrorCode.DUPLICATE_SYMBOL,
          LefDefErrorCode.DUPLICATE_SYMBOL.message("COMPONENT", comp.instanceName),
          comp.span,
        ),
      );
    } else {
      compNames.add(comp.instanceName);
    }
  }

  if (program.componentsDeclaredCount !== undefined && program.componentsDeclaredCount !== program.components.length) {
    diagnostics.push(
      makeDiag(
        LefDefErrorCode.COUNT_MISMATCH,
        LefDefErrorCode.COUNT_MISMATCH.message(
          "COMPONENTS",
          program.componentsDeclaredCount,
          program.components.length,
        ),
        program.componentsSpan ?? DEFAULT_SPAN,
      ),
    );
  }

  const defPinNames = new Set<string>();
  for (const pin of program.designPins) {
    if (defPinNames.has(pin.name)) {
      diagnostics.push(
        makeDiag(LefDefErrorCode.DUPLICATE_SYMBOL, LefDefErrorCode.DUPLICATE_SYMBOL.message("PIN", pin.name), pin.span),
      );
    } else {
      defPinNames.add(pin.name);
    }
  }

  if (program.pinsDeclaredCount !== undefined && program.pinsDeclaredCount !== program.designPins.length) {
    diagnostics.push(
      makeDiag(
        LefDefErrorCode.COUNT_MISMATCH,
        LefDefErrorCode.COUNT_MISMATCH.message("PINS", program.pinsDeclaredCount, program.designPins.length),
        program.pinsSpan ?? DEFAULT_SPAN,
      ),
    );
  }

  const netNames = new Set<string>();
  for (const net of program.nets) {
    if (netNames.has(net.name)) {
      diagnostics.push(
        makeDiag(LefDefErrorCode.DUPLICATE_SYMBOL, LefDefErrorCode.DUPLICATE_SYMBOL.message("NET", net.name), net.span),
      );
    } else {
      netNames.add(net.name);
    }

    if (compNames.size > 0) {
      for (const conn of net.connections) {
        if (conn.instanceName.toUpperCase() !== "PIN" && !compNames.has(conn.instanceName)) {
          diagnostics.push(
            makeDiag(
              LefDefErrorCode.UNDEFINED_SYMBOL,
              LefDefErrorCode.UNDEFINED_SYMBOL.message("COMPONENT", conn.instanceName, `NET '${net.name}'`),
              conn.span,
            ),
          );
        }
      }
    }
  }

  if (program.netsDeclaredCount !== undefined && program.netsDeclaredCount !== program.nets.length) {
    diagnostics.push(
      makeDiag(
        LefDefErrorCode.COUNT_MISMATCH,
        LefDefErrorCode.COUNT_MISMATCH.message("NETS", program.netsDeclaredCount, program.nets.length),
        program.netsSpan ?? DEFAULT_SPAN,
      ),
    );
  }

  // 4. Check terminating END LIBRARY / END DESIGN
  if (program.format === "lef" && !program.hasEndLibrary && (program.layers.length > 0 || program.macros.length > 0)) {
    diagnostics.push(
      makeDiag(
        LefDefErrorCode.MISSING_TERMINATOR,
        LefDefErrorCode.MISSING_TERMINATOR.message("END LIBRARY"),
        program.versionSpan ?? DEFAULT_SPAN,
      ),
    );
  } else if (
    program.format === "def" &&
    !program.hasEndDesign &&
    (program.designName !== undefined || program.components.length > 0 || program.nets.length > 0)
  ) {
    diagnostics.push(
      makeDiag(
        LefDefErrorCode.MISSING_TERMINATOR,
        LefDefErrorCode.MISSING_TERMINATOR.message("END DESIGN"),
        program.designSpan ?? program.versionSpan ?? DEFAULT_SPAN,
      ),
    );
  }

  return diagnostics;
}
