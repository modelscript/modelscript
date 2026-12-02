// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fortran Code Generator & Direct Execution Engine for PSCAD Custom Components.
 * Delegated to first-class DSL package @modelscript/fortran.
 */

import {
  compileFortranStep,
  compileFortranToBytecode,
  type CompiledFortranBytecode,
  type CompiledFortranComponent,
  type FortranExecutionContext,
} from "@modelscript/fortran";
import { isWasmProceduralVmAvailable, WasmProceduralVmInstance } from "@modelscript/runtime";

export {
  buildStepFunction,
  compileFortranSegment,
  compileFortranStep,
  compileFortranToBytecode,
  type CompiledFortranBytecode,
  type CompiledFortranComponent,
  type FortranExecutionContext,
  type FortranStepFunction,
} from "@modelscript/fortran";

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
 * Compiles a PSCAD Fortran segment into a mounted WASM linear-memory VM step
 * component when supported, falling back to `comp.step` otherwise.
 */
export function createMountedFortranVmStep(
  source: string,
  params: Record<string, string | number> = {},
  portDims: Record<string, number> = {},
): CompiledFortranComponent & { dispose: () => void; backendUsed: "wasm" | "ts" } {
  const comp = compileFortranStep(source, params, portDims);
  const compiledBc: CompiledFortranBytecode | null = compileFortranToBytecode(comp.moduleAst, comp.metadata);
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

    for (let i = 0; i < bytecode.inputPorts.length; i++) {
      const portName = bytecode.inputPorts[i]!;
      const val = readFortranCtxInput(ctx, portName);
      vm.inputs[i] = val ?? 0;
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
