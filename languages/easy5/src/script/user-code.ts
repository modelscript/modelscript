// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  compileFortranStep,
  compileFortranToBytecode,
  lintFortran,
  lowerFortranToDae,
  type CompiledFortranComponent,
  type FortranDaeLoweringResult,
  type FortranDiagnostic,
  type FortranExecutionContext,
} from "@modelscript/fortran";
import { isWasmProceduralVmAvailable, WasmProceduralVmInstance, type IDaeBuilder } from "@modelscript/runtime";

/**
 * Handles EASY5 User General (UG/UX) custom component Fortran code blocks.
 */
export function validateUserFortranCode(code: string): FortranDiagnostic[] {
  return lintFortran(code);
}

/**
 * Lowers an EASY5 User General component's Fortran source code directly
 * into the IDaeBuilder linear memory representation.
 */
export function lowerUserComponentToDae(
  builder: IDaeBuilder,
  code: string,
  componentId: string,
): FortranDaeLoweringResult {
  const lines = code.split(/\r?\n/);
  return lowerFortranToDae(builder, lines, componentId);
}

/**
 * Compiles an EASY5 User General component into an in-memory step function
 * for discrete/continuous simulation runners.
 */
export function compileUserComponentStep(
  code: string,
  params: Record<string, string | number> = {},
  portDims: Record<string, number> = {},
): CompiledFortranComponent {
  return compileFortranStep(code, params, portDims);
}

function sameFloat(a: number, b: number): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

function readFortranCtxInput(ctx: FortranExecutionContext, portName: string): number | undefined {
  if (typeof ctx.inputs === "function") return ctx.inputs(portName);
  if (typeof ctx.getInput === "function") return ctx.getInput(portName);
  if (ctx.inputs instanceof Map) {
    const v =
      ctx.inputs.get(portName) ?? ctx.inputs.get(portName.toLowerCase()) ?? ctx.inputs.get(portName.toUpperCase());
    if (v !== undefined) return Number(v);
  } else if (ctx.inputs && typeof ctx.inputs === "object") {
    const rec = ctx.inputs as Record<string, number>;
    const v = rec[portName] ?? rec[portName.toLowerCase()] ?? rec[portName.toUpperCase()];
    if (v !== undefined) return Number(v);
  }
  if (ctx.locals) {
    const v = ctx.locals[portName] ?? ctx.locals[portName.toLowerCase()] ?? ctx.locals[portName.toUpperCase()];
    if (v !== undefined) return Number(v);
  }
  return undefined;
}

/**
 * Compiles an EASY5 User General component into a mounted WASM linear-memory VM step
 * component when supported, falling back transparently to the TypeScript step closure.
 */
export function compileUserComponentWasmStep(
  code: string,
  params: Record<string, string | number> = {},
  portDims: Record<string, number> = {},
): CompiledFortranComponent & { dispose: () => void; backendUsed: "wasm" | "ts" } {
  const comp = compileFortranStep(code, params, portDims);
  const compiledBc = compileFortranToBytecode(comp.moduleAst, comp.metadata);
  if (!compiledBc || !isWasmProceduralVmAvailable()) {
    return {
      ...comp,
      dispose: () => {},
      backendUsed: "ts",
    };
  }

  const { bytecode, slotByUpper } = compiledBc;
  const vm = new WasmProceduralVmInstance(bytecode);
  if (!vm.mount()) {
    return {
      ...comp,
      dispose: () => {},
      backendUsed: "ts",
    };
  }

  const sigInputUpper = new Set(comp.signature.inputs.map((inp) => inp.toUpperCase()));
  const sigOutputUpper = new Set(
    [...comp.signature.outputs, ...comp.signature.args.filter((arg) => !sigInputUpper.has(arg.toUpperCase()))].map(
      (out) => out.toUpperCase(),
    ),
  );
  const lastSlots = new Float64Array(vm.slots);
  const lastStatesReal = new Float64Array(vm.statesReal);
  const lastStatesInt = new Int32Array(vm.statesInt);
  let disposed = false;

  const step = (ctx: FortranExecutionContext = {}): void => {
    if (ctx.onStatementSync || ctx.injectCurrent || ctx.stampBranch || ctx.invokeExternalSubroutine) {
      comp.step(ctx);
      return;
    }

    // Sync any explicit caller locals into matching slots first
    if (ctx.locals) {
      for (const [k, v] of Object.entries(ctx.locals)) {
        if (typeof v === "number" || typeof v === "boolean") {
          const slotIdx = slotByUpper.get(k.toUpperCase());
          if (slotIdx !== undefined) {
            vm.slots[slotIdx] = Number(v);
          }
        }
      }
    }

    // Sync referencedPorts and sig.inputs into vm.inputs and vm.slots
    for (let i = 0; i < bytecode.inputPorts.length; i++) {
      const portName = bytecode.inputPorts[i]!;
      const val = readFortranCtxInput(ctx, portName);
      if (val !== undefined) {
        vm.inputs[i] = val;
      } else {
        vm.inputs[i] = 0;
      }
    }
    for (const inp of comp.signature.inputs) {
      const slotIdx = slotByUpper.get(inp.toUpperCase());
      if (slotIdx !== undefined) {
        const val = readFortranCtxInput(ctx, inp);
        if (val !== undefined) {
          vm.slots[slotIdx] = val;
        }
      }
    }

    // Sync external STORF/STORI buffers into VM state if provided
    if (ctx.storf) {
      const n = Math.min(ctx.storf.length, vm.statesReal.length);
      for (let i = 0; i < n; i++) {
        vm.statesReal[i] = ctx.storf[i]!;
      }
    }
    if (ctx.stori) {
      const n = Math.min(ctx.stori.length, vm.statesInt.length);
      for (let i = 0; i < n; i++) {
        vm.statesInt[i] = ctx.stori[i]!;
      }
    }

    // Re-upload pinned WASM buffers only if slots/states were externally modified
    let buffersDirty = false;
    for (let i = 0; i < vm.slots.length; i++) {
      if (!sameFloat(vm.slots[i]!, lastSlots[i]!)) {
        buffersDirty = true;
        break;
      }
    }
    if (!buffersDirty) {
      for (let i = 0; i < vm.statesReal.length; i++) {
        if (!sameFloat(vm.statesReal[i]!, lastStatesReal[i]!)) {
          buffersDirty = true;
          break;
        }
      }
    }
    if (!buffersDirty) {
      for (let i = 0; i < vm.statesInt.length; i++) {
        if (vm.statesInt[i] !== lastStatesInt[i]) {
          buffersDirty = true;
          break;
        }
      }
    }
    if (buffersDirty && !disposed) {
      vm.dispose();
      vm.mount();
    }

    vm.step({
      time: ctx.time ?? 0,
      dt: ctx.dt ?? 0.001,
      firstStep: ctx.firstStep ?? false,
      lastStep: ctx.lastStep ?? false,
      persistent: !disposed,
    });

    lastSlots.set(vm.slots);
    lastStatesReal.set(vm.statesReal);
    lastStatesInt.set(vm.statesInt);

    // Write slots (excluding __ scratch slots) back to ctx.locals / ctx.outputs
    for (let i = 0; i < bytecode.slotNames.length; i++) {
      const slotName = bytecode.slotNames[i]!;
      if (slotName.startsWith("__")) continue;
      const val = vm.slots[i] ?? 0;
      if (ctx.locals) {
        ctx.locals[slotName] = val;
      }
      if (sigOutputUpper.has(slotName.toUpperCase())) {
        if (ctx.outputs instanceof Map) {
          ctx.outputs.set(slotName, val);
        } else if (ctx.outputs && typeof ctx.outputs === "object") {
          (ctx.outputs as Record<string, number>)[slotName] = val;
        }
      }
    }

    // Write output ports back to ctx.setOutput / ctx.outputs / ctx.locals
    for (let i = 0; i < bytecode.outputPorts.length; i++) {
      const portName = bytecode.outputPorts[i]!;
      const val = vm.outputs[i] ?? 0;
      if (typeof ctx.setOutput === "function") {
        ctx.setOutput(portName, val);
      }
      if (ctx.outputs instanceof Map) {
        ctx.outputs.set(portName, val);
      } else if (ctx.outputs && typeof ctx.outputs === "object") {
        (ctx.outputs as Record<string, number>)[portName] = val;
      }
      if (ctx.locals) {
        ctx.locals[portName] = val;
      }
    }

    // Write real and integer state buffers back to ctx.storf / ctx.stori
    if (ctx.storf) {
      const n = Math.min(ctx.storf.length, vm.statesReal.length);
      for (let i = 0; i < n; i++) {
        ctx.storf[i] = vm.statesReal[i]!;
      }
    }
    if (ctx.stori) {
      const n = Math.min(ctx.stori.length, vm.statesInt.length);
      for (let i = 0; i < n; i++) {
        ctx.stori[i] = vm.statesInt[i]!;
      }
    }
  };

  return {
    ...comp,
    step,
    dispose: () => {
      disposed = true;
      vm.dispose();
    },
    backendUsed: "wasm",
  };
}
