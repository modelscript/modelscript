// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Semantic Linter for `@modelscript/blif` (BLIF1001–BLIF4002).
 */

import { BlifErrorCode, type BlifDiagnosticSeverity } from "../errors.js";
import { parseBlif } from "../parser/index.js";
import type { BlifModel, BlifProgram, BlifSpan } from "../types.js";

export { BlifErrorCode, type BlifDiagnosticSeverity };

export interface BlifDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: BlifDiagnosticSeverity | "info";
  message: string;
  span: BlifSpan;
}

function makeDiag(
  entry: { code: number; id: string; rule: string; severity: BlifDiagnosticSeverity },
  message: string,
  span: BlifSpan,
): BlifDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    span,
  };
}

function lintModel(model: BlifModel, definedModels: Map<string, BlifModel>, diagnostics: BlifDiagnostic[]): void {
  if (!model.hasEnd) {
    diagnostics.push(makeDiag(BlifErrorCode.MISSING_END, BlifErrorCode.MISSING_END.message(model.name), model.span));
  }

  const inputSet = new Set<string>();
  const outputSet = new Set<string>();
  const clockSet = new Set<string>();
  const drivenSet = new Set<string>();
  const usedSet = new Set<string>();

  for (const decl of model.inputs) {
    if (inputSet.has(decl.name)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.DUPLICATE_SIGNAL,
          BlifErrorCode.DUPLICATE_SIGNAL.message(decl.name, ".inputs"),
          decl.span,
        ),
      );
    } else {
      inputSet.add(decl.name);
    }
  }

  for (const decl of model.outputs) {
    if (outputSet.has(decl.name)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.DUPLICATE_SIGNAL,
          BlifErrorCode.DUPLICATE_SIGNAL.message(decl.name, ".outputs"),
          decl.span,
        ),
      );
    } else {
      outputSet.add(decl.name);
    }
  }

  for (const decl of model.clocks) {
    if (clockSet.has(decl.name)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.DUPLICATE_SIGNAL,
          BlifErrorCode.DUPLICATE_SIGNAL.message(decl.name, ".clock"),
          decl.span,
        ),
      );
    } else {
      clockSet.add(decl.name);
    }
  }

  // Pass 1: Collect all signal drivers and validate gate cubes & latch specifications
  for (const gate of model.names) {
    if (drivenSet.has(gate.output) || inputSet.has(gate.output)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.DUPLICATE_SIGNAL,
          BlifErrorCode.DUPLICATE_SIGNAL.message(gate.output, "driver"),
          gate.span,
        ),
      );
    } else {
      drivenSet.add(gate.output);
    }

    if (gate.inputs.length > 0 && gate.cubes.length === 0) {
      diagnostics.push(
        makeDiag(BlifErrorCode.EMPTY_NAMES_COVER, BlifErrorCode.EMPTY_NAMES_COVER.message(gate.output), gate.span),
      );
    }

    for (const cube of gate.cubes) {
      if (cube.inputs.length !== gate.inputs.length) {
        diagnostics.push(
          makeDiag(
            BlifErrorCode.CUBE_WIDTH_MISMATCH,
            BlifErrorCode.CUBE_WIDTH_MISMATCH.message(gate.output, gate.inputs.length, cube.inputs.length),
            cube.span,
          ),
        );
      }
      if (!/^[01-]*$/.test(cube.inputs) || !/^[01]$/.test(cube.output)) {
        const invalidPattern = !/^[01-]*$/.test(cube.inputs) ? cube.inputs : cube.output;
        diagnostics.push(
          makeDiag(
            BlifErrorCode.INVALID_CUBE_CHAR,
            BlifErrorCode.INVALID_CUBE_CHAR.message(gate.output, invalidPattern),
            cube.span,
          ),
        );
      }
    }
  }

  for (const latch of model.latches) {
    if (drivenSet.has(latch.output) || inputSet.has(latch.output)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.DUPLICATE_SIGNAL,
          BlifErrorCode.DUPLICATE_SIGNAL.message(latch.output, "latch driver"),
          latch.span,
        ),
      );
    } else {
      drivenSet.add(latch.output);
    }

    if (latch.rawLatchType !== undefined) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.INVALID_LATCH_SPEC,
          BlifErrorCode.INVALID_LATCH_SPEC.message(
            latch.output,
            `unsupported latch type '${latch.rawLatchType}' (expected fe, re, ah, al, or as)`,
          ),
          latch.span,
        ),
      );
    }

    if (
      latch.initValue !== undefined &&
      (!Number.isInteger(latch.initValue) || latch.initValue < 0 || latch.initValue > 3)
    ) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.INVALID_LATCH_SPEC,
          BlifErrorCode.INVALID_LATCH_SPEC.message(
            latch.output,
            `initial value ${latch.initValue} must be 0, 1, 2 (don't care), or 3 (unknown)`,
          ),
          latch.span,
        ),
      );
    }
  }

  for (const sub of model.subckts) {
    const target = definedModels.get(sub.modelName);
    if (target === undefined) {
      diagnostics.push(
        makeDiag(BlifErrorCode.UNKNOWN_SUBCKT, BlifErrorCode.UNKNOWN_SUBCKT.message(sub.modelName), sub.span),
      );
      for (const b of sub.bindings) {
        drivenSet.add(b.actual);
        usedSet.add(b.actual);
      }
      continue;
    }
    const targetOutputs = new Set(target.outputs.map((o) => o.name));
    for (const b of sub.bindings) {
      if (targetOutputs.has(b.formal)) {
        drivenSet.add(b.actual);
      } else {
        usedSet.add(b.actual);
      }
    }
  }

  const isKnownSource = (sig: string): boolean => inputSet.has(sig) || clockSet.has(sig) || drivenSet.has(sig);

  // Pass 2: Validate all signal consumers have a valid source
  for (const gate of model.names) {
    for (const inSig of gate.inputs) {
      usedSet.add(inSig);
      if (!isKnownSource(inSig)) {
        diagnostics.push(
          makeDiag(
            BlifErrorCode.UNDEFINED_SIGNAL,
            BlifErrorCode.UNDEFINED_SIGNAL.message(inSig, `'.names ... ${gate.output}'`),
            gate.span,
          ),
        );
      }
    }
  }

  for (const latch of model.latches) {
    usedSet.add(latch.input);
    if (!isKnownSource(latch.input)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.UNDEFINED_SIGNAL,
          BlifErrorCode.UNDEFINED_SIGNAL.message(latch.input, `'.latch ... ${latch.output}'`),
          latch.span,
        ),
      );
    }
    if (latch.control !== undefined && latch.control.toUpperCase() !== "NIL") {
      usedSet.add(latch.control);
      if (!isKnownSource(latch.control)) {
        diagnostics.push(
          makeDiag(
            BlifErrorCode.UNDEFINED_SIGNAL,
            BlifErrorCode.UNDEFINED_SIGNAL.message(latch.control, `'.latch' control for '${latch.output}'`),
            latch.span,
          ),
        );
      }
    }
  }

  for (const sub of model.subckts) {
    const target = definedModels.get(sub.modelName);
    if (target === undefined) continue;
    const targetOutputs = new Set(target.outputs.map((o) => o.name));
    for (const b of sub.bindings) {
      if (!targetOutputs.has(b.formal) && !isKnownSource(b.actual)) {
        diagnostics.push(
          makeDiag(
            BlifErrorCode.UNDEFINED_SIGNAL,
            BlifErrorCode.UNDEFINED_SIGNAL.message(b.actual, `'.subckt ${sub.modelName}'`),
            b.span,
          ),
        );
      }
    }
  }

  for (const outDecl of model.outputs) {
    if (!isKnownSource(outDecl.name)) {
      diagnostics.push(
        makeDiag(
          BlifErrorCode.UNDEFINED_SIGNAL,
          BlifErrorCode.UNDEFINED_SIGNAL.message(outDecl.name, "'.outputs'"),
          outDecl.span,
        ),
      );
    }
  }

  // Pass 3: Detect unused inputs and internal signals
  for (const inDecl of model.inputs) {
    if (!usedSet.has(inDecl.name) && !outputSet.has(inDecl.name)) {
      diagnostics.push(
        makeDiag(BlifErrorCode.UNUSED_SIGNAL, BlifErrorCode.UNUSED_SIGNAL.message(inDecl.name), inDecl.span),
      );
    }
  }

  for (const gate of model.names) {
    if (!usedSet.has(gate.output) && !outputSet.has(gate.output)) {
      diagnostics.push(
        makeDiag(BlifErrorCode.UNUSED_SIGNAL, BlifErrorCode.UNUSED_SIGNAL.message(gate.output), gate.span),
      );
    }
  }
}

/**
 * Runs syntactic and semantic validation checks on a BLIF source string or parsed {@link BlifProgram}.
 */
export function lintBlif(textOrProgram: string | BlifProgram): BlifDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseBlif(textOrProgram) : textOrProgram;
  const diagnostics: BlifDiagnostic[] = program.parseDiagnostics.map((d) => ({ ...d }));

  const definedModels = new Map<string, BlifModel>();
  for (const model of program.models) {
    if (!definedModels.has(model.name)) {
      definedModels.set(model.name, model);
    }
  }

  for (const model of program.models) {
    lintModel(model, definedModels, diagnostics);
  }

  return diagnostics;
}
