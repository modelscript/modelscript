// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Wasm-Machina In-Browser / Node Binary Runner for PSS/E `dsusr.dll` (`USRMDL`)
 *
 * Executes compiled Windows PE32+ (`dsusr.dll`), Linux ELF64 (`libdsusr.so`), and macOS Mach-O
 * user-written dynamic models directly inside ModelScript's Wasm-Machina x86_64/ARM64 CPU
 * emulator (`@modelscript/exchange`) without native host FFI dependencies.
 *
 * Supports the standard PSS/E `MODE = 1` (initialization), `MODE = 2` (rate-of-change `DSTATE`
 * evaluation), and `MODE = 3` (algebraic output `EFD`/`PMECH` evaluation) calling convention:
 *   `SUBROUTINE <MODEL_NAME>(MC, ISLOT, MODE)`
 * as well as direct pointer-marshaled C/Fortran user-defined excitation, governor, and IBR DLLs.
 */

import {
  AArch64Cpu,
  CPU_TYPE_ARM64,
  CRuntimeManager,
  ElfLoader,
  type GuestMemorySpace,
  MachoLoader,
  PeLoader,
  X86Cpu,
} from "@modelscript/exchange";
import type { PsseDynamicModelIO, PsseLinkedDynamicInstance } from "../catalog/wasm-dyr-loader.js";

export type PsseUsrDllAbi = "c_shim" | "fortran";

export interface PsseUsrDllStepContext {
  /** 1-based machine or device index (`MC`, default 1). */
  mc?: number | undefined;
  /** 1-based starting offset into `CON`/`STATE`/`DSTATE` (`ISLOT`, default 1). */
  islot?: number | undefined;
  /** Calling ABI (`"c_shim"` pointer args or `"fortran"` `(MC, ISLOT, MODE)` by-reference + `COMON4`). */
  abi?: PsseUsrDllAbi | undefined;
  /** Current simulation time in seconds (`TIME`). */
  time: number;
  /** Integration time step in seconds (`DELT`). */
  delt: number;
  /** Model parameter array (`CON`). */
  con: readonly number[] | Float64Array;
  /** State vector (`STATE`). */
  state: Float64Array;
  /** State derivative vector (`DSTATE`). */
  dstate: Float64Array;
  /** Generator terminal voltage magnitude in pu (`ETERM(MC)`). */
  eterm: number;
  /** Generator rotor speed deviation in pu (`SPEED(MC)`). */
  speed: number;
  /** Current field voltage command in pu (`EFD(MC)`). */
  efd: number;
  /** Current mechanical power in pu (`PMECH(MC)`). */
  pmech: number;
}

export interface PsseUsrDllStepResult {
  efd: number;
  pmech: number;
  state: Float64Array;
  dstate: Float64Array;
}

export class PsseWasmMachinaDllRunner {
  public readonly format: "pe" | "elf" | "macho";
  public readonly loader: PeLoader | ElfLoader | MachoLoader;
  public readonly memory: GuestMemorySpace;
  public readonly cruntime: CRuntimeManager;
  public readonly cpu: X86Cpu | AArch64Cpu;

  private readonly exportAddresses = new Map<string, bigint>();
  private readonly defaultAbi: PsseUsrDllAbi;
  private slotCapacity = 1024;
  private machCapacity = 256;
  public readonly mcPtr: bigint;
  public readonly islotPtr: bigint;
  public readonly modePtr: bigint;
  public readonly timePtr: bigint;
  public readonly deltPtr: bigint;
  public readonly comon4Ptr: bigint;
  public conPtr: bigint;
  public statePtr: bigint;
  public dstatePtr: bigint;
  public varPtr: bigint;
  public etermPtr: bigint;
  public efdPtr: bigint;
  public pmechPtr: bigint;
  public speedPtr: bigint;

  constructor(
    binaryBuffer: Uint8Array,
    options?: { preferredBase?: bigint | undefined; abi?: PsseUsrDllAbi | undefined },
  ) {
    this.defaultAbi = options?.abi ?? "c_shim";
    if (binaryBuffer.length >= 2 && binaryBuffer[0] === 0x4d && binaryBuffer[1] === 0x5a) {
      this.format = "pe";
      const peLoader = new PeLoader(binaryBuffer);
      this.loader = peLoader;
      this.memory = peLoader.mapImageToMemory(options?.preferredBase);
      this.cruntime = new CRuntimeManager(this.memory);
    } else if (
      binaryBuffer.length >= 4 &&
      binaryBuffer[0] === 0x7f &&
      binaryBuffer[1] === 0x45 &&
      binaryBuffer[2] === 0x4c &&
      binaryBuffer[3] === 0x46
    ) {
      this.format = "elf";
      const elfLoader = new ElfLoader(binaryBuffer);
      this.loader = elfLoader;
      this.memory = elfLoader.mapImageToMemory(options?.preferredBase);
      this.cruntime = new CRuntimeManager(this.memory);
    } else if (
      binaryBuffer.length >= 4 &&
      ((binaryBuffer[0] === 0xcf && binaryBuffer[1] === 0xfa && binaryBuffer[2] === 0xed && binaryBuffer[3] === 0xfe) ||
        (binaryBuffer[0] === 0xfe &&
          binaryBuffer[1] === 0xed &&
          binaryBuffer[2] === 0xfa &&
          binaryBuffer[3] === 0xcf) ||
        (binaryBuffer[0] === 0xca && binaryBuffer[1] === 0xfe && binaryBuffer[2] === 0xba && binaryBuffer[3] === 0xbe))
    ) {
      this.format = "macho";
      const machoLoader = new MachoLoader(binaryBuffer);
      this.loader = machoLoader;
      this.memory = machoLoader.mapImageToMemory(options?.preferredBase);
      this.cruntime = new CRuntimeManager(this.memory);
    } else {
      throw new Error(
        "Unsupported PSS/E USRMDL binary format: expected Windows PE ('dsusr.dll'), Linux ELF ('libdsusr.so'), or macOS Mach-O ('.dylib').",
      );
    }

    // Allocate PSS/E global dynamics arrays in guest memory (with dynamic expansion in stepModel)
    this.mcPtr = this.cruntime.malloc(16);
    this.islotPtr = this.cruntime.malloc(16);
    this.modePtr = this.cruntime.malloc(16);
    this.timePtr = this.cruntime.malloc(16);
    this.deltPtr = this.cruntime.malloc(16);
    this.comon4Ptr = this.cruntime.malloc(128);
    this.conPtr = this.cruntime.malloc(this.slotCapacity * 8);
    this.statePtr = this.cruntime.malloc(this.slotCapacity * 8);
    this.dstatePtr = this.cruntime.malloc(this.slotCapacity * 8);
    this.varPtr = this.cruntime.malloc(this.slotCapacity * 8);
    this.etermPtr = this.cruntime.malloc(this.machCapacity * 8);
    this.efdPtr = this.cruntime.malloc(this.machCapacity * 8);
    this.pmechPtr = this.cruntime.malloc(this.machCapacity * 8);
    this.speedPtr = this.cruntime.malloc(this.machCapacity * 8);

    this.registerPsseHostShims();

    if (this.loader instanceof PeLoader) {
      this.cpu = new X86Cpu(this.memory, this.loader.header.is64Bit, this.cruntime, "win64");
      this.hookPeImports(this.loader);
      for (const [name, sym] of this.loader.exports) {
        this.exportAddresses.set(name, this.memory.baseAddress + BigInt(sym.rva));
      }
      if (this.loader.header.entryPointRva > 0) {
        const dllMainAddr = this.memory.baseAddress + BigInt(this.loader.header.entryPointRva);
        this.cpu.callFunction(dllMainAddr, [this.memory.baseAddress, 1n, 0n]);
      }
    } else if (this.loader instanceof ElfLoader) {
      if (this.loader.header.machine === 0xb7) {
        this.cpu = new AArch64Cpu(this.memory, this.cruntime);
      } else {
        this.cpu = new X86Cpu(this.memory, this.loader.header.is64Bit, this.cruntime, "systemv");
      }
      this.hookElfRelocations(this.loader);
      for (const [name, sym] of this.loader.symbols) {
        this.exportAddresses.set(name, this.memory.baseAddress + sym.value);
      }
      if (this.loader.initArrayRvas.length > 0) {
        const addrs = this.loader.initArrayRvas.map((rva) => this.memory.baseAddress + rva);
        this.cpu.executeStaticConstructors(addrs);
      }
    } else {
      const machoLoader = this.loader;
      if (machoLoader.header.cputype === CPU_TYPE_ARM64) {
        this.cpu = new AArch64Cpu(this.memory, this.cruntime);
      } else {
        this.cpu = new X86Cpu(this.memory, machoLoader.header.is64Bit, this.cruntime, "systemv");
      }
      for (const [funcName] of this.cruntime.handlers) {
        this.cpu.registerHostHook(funcName);
      }
      for (const [name, sym] of machoLoader.symbols) {
        this.exportAddresses.set(name, machoLoader.resolveSymbolAddress(sym));
      }
      if (machoLoader.initFuncAddresses.length > 0) {
        this.cpu.executeStaticConstructors(machoLoader.initFuncAddresses);
      }
    }
  }

  private registerPsseHostShims(): void {
    this.cruntime.handlers.set("psse_con_ptr", (ctx) => ctx.cpu.setReturnInt(this.conPtr));
    this.cruntime.handlers.set("psse_state_ptr", (ctx) => ctx.cpu.setReturnInt(this.statePtr));
    this.cruntime.handlers.set("psse_dstate_ptr", (ctx) => ctx.cpu.setReturnInt(this.dstatePtr));
    this.cruntime.handlers.set("psse_var_ptr", (ctx) => ctx.cpu.setReturnInt(this.varPtr));
    this.cruntime.handlers.set("psse_eterm_ptr", (ctx) => ctx.cpu.setReturnInt(this.etermPtr));
    this.cruntime.handlers.set("psse_efd_ptr", (ctx) => ctx.cpu.setReturnInt(this.efdPtr));
    this.cruntime.handlers.set("psse_pmech_ptr", (ctx) => ctx.cpu.setReturnInt(this.pmechPtr));
    this.cruntime.handlers.set("psse_speed_ptr", (ctx) => ctx.cpu.setReturnInt(this.speedPtr));
    this.cruntime.handlers.set("psse_time_ptr", (ctx) => ctx.cpu.setReturnInt(this.timePtr));
    this.cruntime.handlers.set("psse_delt_ptr", (ctx) => ctx.cpu.setReturnInt(this.deltPtr));
    this.cruntime.handlers.set("psse_comon4_ptr", (ctx) => ctx.cpu.setReturnInt(this.comon4Ptr));
  }

  private growFloat64Buffer(oldPtr: bigint, oldCount: number, newCount: number): bigint {
    const nextPtr = this.cruntime.malloc(newCount * 8);
    const oldOff = Number(oldPtr - this.memory.baseAddress);
    const nextOff = Number(nextPtr - this.memory.baseAddress);
    for (let i = 0; i < oldCount; i++) {
      const val = this.memory.dataView.getFloat64(oldOff + i * 8, true);
      this.memory.dataView.setFloat64(nextOff + i * 8, val, true);
    }
    return nextPtr;
  }

  private ensureCapacity(requiredMach: number, requiredSlots: number): void {
    if (requiredMach > this.machCapacity) {
      let nextMach = this.machCapacity;
      while (nextMach < requiredMach) nextMach *= 2;
      this.etermPtr = this.growFloat64Buffer(this.etermPtr, this.machCapacity, nextMach);
      this.efdPtr = this.growFloat64Buffer(this.efdPtr, this.machCapacity, nextMach);
      this.pmechPtr = this.growFloat64Buffer(this.pmechPtr, this.machCapacity, nextMach);
      this.speedPtr = this.growFloat64Buffer(this.speedPtr, this.machCapacity, nextMach);
      this.machCapacity = nextMach;
    }
    if (requiredSlots > this.slotCapacity) {
      let nextSlots = this.slotCapacity;
      while (nextSlots < requiredSlots) nextSlots *= 2;
      this.conPtr = this.growFloat64Buffer(this.conPtr, this.slotCapacity, nextSlots);
      this.statePtr = this.growFloat64Buffer(this.statePtr, this.slotCapacity, nextSlots);
      this.dstatePtr = this.growFloat64Buffer(this.dstatePtr, this.slotCapacity, nextSlots);
      this.varPtr = this.growFloat64Buffer(this.varPtr, this.slotCapacity, nextSlots);
      this.slotCapacity = nextSlots;
    }
  }

  private hookPeImports(peLoader: PeLoader): void {
    const hookMap = new Map<string, bigint>();
    for (const [funcName] of this.cruntime.handlers) {
      hookMap.set(funcName, this.cpu.registerHostHook(funcName));
    }
    for (const imp of peLoader.imports) {
      let hookAddr = hookMap.get(imp.functionName);
      if (!hookAddr) {
        hookAddr = this.cpu.registerHostHook(imp.functionName);
        hookMap.set(imp.functionName, hookAddr);
      }
      const targetOff = imp.iatRva;
      if (targetOff >= 0 && targetOff + (peLoader.header.is64Bit ? 8 : 4) <= this.memory.size) {
        if (peLoader.header.is64Bit) {
          this.memory.dataView.setBigUint64(targetOff, hookAddr, true);
        } else {
          this.memory.dataView.setUint32(targetOff, Number(hookAddr & 0xffffffffn), true);
        }
      }
    }
  }

  private hookElfRelocations(elfLoader: ElfLoader): void {
    const hookMap = new Map<string, bigint>();
    for (const [funcName] of this.cruntime.handlers) {
      hookMap.set(funcName, this.cpu.registerHostHook(funcName));
    }
    elfLoader.applyDynamicRelocations((name) => {
      let hookAddr = hookMap.get(name);
      if (!hookAddr && this.cruntime.handlers.has(name)) {
        hookAddr = this.cpu.registerHostHook(name);
        hookMap.set(name, hookAddr);
      }
      return hookAddr ?? null;
    });
  }

  public getExportAddr(symbolName: string): bigint | undefined {
    const lower = symbolName.toLowerCase();
    const upper = symbolName.toUpperCase();
    return (
      this.exportAddresses.get(symbolName) ??
      this.exportAddresses.get(upper) ??
      this.exportAddresses.get(lower) ??
      this.exportAddresses.get(`${lower}_`) ??
      this.exportAddresses.get(`_${symbolName}`) ??
      this.exportAddresses.get(`_${lower}_`)
    );
  }

  public getExportedSymbols(): string[] {
    return Array.from(this.exportAddresses.keys());
  }

  /**
   * Executes a PSS/E user-written model subroutine for `MODE = 1` (init), `MODE = 2` (`DSTATE`),
   * or `MODE = 3` (`EFD`/`PMECH` outputs) inside the Wasm-Machina binary emulator.
   *
   * Passes `(conPtr, statePtr, dstatePtr, etermPtr, efdPtr, pmechPtr, speedPtr, mcPtr, islotPtr, modePtr)`
   * in integer/pointer registers (RCX/RDX/R8/R9 on Win64; RDI/RSI/RDX/RCX/R8/R9 on System V)
   * and `(time, delt)` in floating-point registers.
   */
  public stepModel(symbolName: string, mode: 1 | 2 | 3, ctx: PsseUsrDllStepContext): PsseUsrDllStepResult {
    const fnAddr = this.getExportAddr(symbolName);
    if (!fnAddr) {
      throw new Error(
        `PSS/E USRMDL subroutine '${symbolName}' not found in binary exports: [${this.getExportedSymbols().join(", ")}]`,
      );
    }

    const mc = ctx.mc ?? 1;
    const islot = ctx.islot ?? 1;
    if (!Number.isInteger(mc) || mc < 1 || mc > 65536) {
      throw new RangeError(`PSS/E USRMDL mc index out of bounds: ${mc} (expected integer in [1, 65536]).`);
    }
    if (!Number.isInteger(islot) || islot < 1 || islot > 1048576) {
      throw new RangeError(`PSS/E USRMDL islot index out of bounds: ${islot} (expected integer in [1, 1048576]).`);
    }
    const mcIdx = mc - 1;
    const slotIdx = islot - 1;
    const reqSlots = slotIdx + Math.max(ctx.con.length, ctx.state.length, ctx.dstate.length);
    if (reqSlots > 1048576) {
      throw new RangeError(`PSS/E USRMDL slot range [${islot}, ${reqSlots}] exceeds maximum slot capacity (1048576).`);
    }
    this.ensureCapacity(mc, reqSlots);

    const mcOff = Number(this.mcPtr - this.memory.baseAddress);
    const islotOff = Number(this.islotPtr - this.memory.baseAddress);
    const modeOff = Number(this.modePtr - this.memory.baseAddress);
    const timeOff = Number(this.timePtr - this.memory.baseAddress);
    const deltOff = Number(this.deltPtr - this.memory.baseAddress);
    const comon4Off = Number(this.comon4Ptr - this.memory.baseAddress);
    const conOff = Number(this.conPtr - this.memory.baseAddress);
    const stateOff = Number(this.statePtr - this.memory.baseAddress);
    const dstateOff = Number(this.dstatePtr - this.memory.baseAddress);
    const etermOff = Number(this.etermPtr - this.memory.baseAddress);
    const efdOff = Number(this.efdPtr - this.memory.baseAddress);
    const pmechOff = Number(this.pmechPtr - this.memory.baseAddress);
    const speedOff = Number(this.speedPtr - this.memory.baseAddress);

    this.memory.dataView.setInt32(mcOff, mc, true);
    this.memory.dataView.setInt32(islotOff, islot, true);
    this.memory.dataView.setInt32(modeOff, mode, true);
    this.memory.dataView.setFloat64(timeOff, ctx.time, true);
    this.memory.dataView.setFloat64(deltOff, ctx.delt, true);

    // Populate PSS/E COMON4 descriptor block: [TIME, DELT, MC, ISLOT, MODE, pointers...]
    this.memory.dataView.setFloat64(comon4Off + 0, ctx.time, true);
    this.memory.dataView.setFloat64(comon4Off + 8, ctx.delt, true);
    this.memory.dataView.setInt32(comon4Off + 16, mc, true);
    this.memory.dataView.setInt32(comon4Off + 20, islot, true);
    this.memory.dataView.setInt32(comon4Off + 24, mode, true);
    this.memory.dataView.setBigUint64(comon4Off + 32, this.conPtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 40, this.statePtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 48, this.dstatePtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 56, this.varPtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 64, this.etermPtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 72, this.efdPtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 80, this.pmechPtr, true);
    this.memory.dataView.setBigUint64(comon4Off + 88, this.speedPtr, true);

    for (let i = 0; i < ctx.con.length; i++) {
      this.memory.dataView.setFloat64(conOff + (slotIdx + i) * 8, ctx.con[i]!, true);
    }
    const nState = ctx.state.length;
    for (let i = 0; i < nState; i++) {
      this.memory.dataView.setFloat64(stateOff + (slotIdx + i) * 8, ctx.state[i]!, true);
      this.memory.dataView.setFloat64(dstateOff + (slotIdx + i) * 8, ctx.dstate[i] ?? 0.0, true);
    }

    this.memory.dataView.setFloat64(etermOff + mcIdx * 8, ctx.eterm, true);
    this.memory.dataView.setFloat64(efdOff + mcIdx * 8, ctx.efd, true);
    this.memory.dataView.setFloat64(pmechOff + mcIdx * 8, ctx.pmech, true);
    this.memory.dataView.setFloat64(speedOff + mcIdx * 8, ctx.speed, true);

    const abi = ctx.abi ?? this.defaultAbi;
    const slotByteOff = BigInt(slotIdx * 8);
    const mcByteOff = BigInt(mcIdx * 8);
    const callArgs =
      abi === "fortran"
        ? [this.mcPtr, this.islotPtr, this.modePtr, this.comon4Ptr]
        : [
            this.conPtr + slotByteOff,
            this.statePtr + slotByteOff,
            this.dstatePtr + slotByteOff,
            this.efdPtr + mcByteOff,
            this.etermPtr + mcByteOff,
            this.pmechPtr + mcByteOff,
            this.speedPtr + mcByteOff,
            this.mcPtr,
            this.islotPtr,
            this.modePtr,
            this.comon4Ptr,
          ];
    this.cpu.callFunction(fnAddr, callArgs, [ctx.time, ctx.delt]);

    const updatedState = new Float64Array(ctx.state.length);
    const updatedDstate = new Float64Array(ctx.dstate.length);
    for (let i = 0; i < nState; i++) {
      updatedState[i] = this.memory.dataView.getFloat64(stateOff + (slotIdx + i) * 8, true);
      updatedDstate[i] = this.memory.dataView.getFloat64(dstateOff + (slotIdx + i) * 8, true);
    }

    const updatedEfd = this.memory.dataView.getFloat64(efdOff + mcIdx * 8, true);
    const updatedPmech = this.memory.dataView.getFloat64(pmechOff + mcIdx * 8, true);

    return {
      efd: updatedEfd,
      pmech: updatedPmech,
      state: updatedState,
      dstate: updatedDstate,
    };
  }

  /**
   * Adapts this Wasm-Machina user-written DLL runner into a `PsseLinkedDynamicInstance`
   * compatible with `simulatePsseTransient(..., { fmuModels })`.
   */
  public toDynamicInstance(
    options: {
      symbolName?: string | undefined;
      busNumber?: number | undefined;
      con?: readonly number[] | undefined;
      nStates?: number | undefined;
      mc?: number | undefined;
      islot?: number | undefined;
      abi?: PsseUsrDllAbi | undefined;
    } = {},
  ): PsseLinkedDynamicInstance {
    const exports = this.getExportedSymbols();
    const resolvedSymbol =
      options.symbolName ??
      exports.find((s) => !s.startsWith("__") && !s.startsWith("DllMain") && !s.startsWith("_init")) ??
      exports[0];
    if (!resolvedSymbol) {
      throw new Error("No exported USRMDL subroutine found in binary.");
    }
    const busNumber = options.busNumber ?? 1;
    const con = options.con ?? [];
    const nStates = Math.max(1, options.nStates ?? 8);
    let state: Float64Array<ArrayBufferLike> = new Float64Array(nStates);
    let dstate: Float64Array<ArrayBufferLike> = new Float64Array(nStates);
    let lastTime = 0;

    return {
      busNumber,
      modelName: resolvedSymbol,
      init: (io: PsseDynamicModelIO) => {
        state = new Float64Array(nStates) as Float64Array<ArrayBufferLike>;
        dstate = new Float64Array(nStates) as Float64Array<ArrayBufferLike>;
        lastTime = 0;
        const res = this.stepModel(resolvedSymbol, 1, {
          mc: options.mc,
          islot: options.islot,
          abi: options.abi,
          time: 0,
          delt: 0.01,
          con,
          state,
          dstate,
          eterm: io.eterm,
          speed: io.speedDev,
          efd: io.efd,
          pmech: io.pmech,
        });
        state = res.state;
        dstate = res.dstate;
      },
      doStep: (tSec: number, dtSec: number, io: PsseDynamicModelIO) => {
        const dt = dtSec > 0 ? dtSec : Math.max(1e-4, tSec - lastTime);
        lastTime = tSec;
        const derivRes = this.stepModel(resolvedSymbol, 2, {
          mc: options.mc,
          islot: options.islot,
          abi: options.abi,
          time: tSec,
          delt: dt,
          con,
          state,
          dstate,
          eterm: io.eterm,
          speed: io.speedDev,
          efd: io.efd,
          pmech: io.pmech,
        });
        state = derivRes.state;
        dstate = derivRes.dstate;
        for (let i = 0; i < state.length; i++) {
          state[i] = (state[i] ?? 0) + dt * (dstate[i] ?? 0);
        }
        const outRes = this.stepModel(resolvedSymbol, 3, {
          mc: options.mc,
          islot: options.islot,
          abi: options.abi,
          time: tSec,
          delt: dt,
          con,
          state,
          dstate,
          eterm: io.eterm,
          speed: io.speedDev,
          efd: io.efd,
          pmech: io.pmech,
        });
        return { efd: outRes.efd, pmech: outRes.pmech };
      },
    };
  }
}

/**
 * Loads a compiled `dsusr.dll` / `libdsusr.so` / Mach-O binary into Wasm-Machina and
 * returns a `PsseLinkedDynamicInstance` ready for `simulatePsseTransient`.
 */
export function linkUsrDllToDynamicInstance(
  binaryBuffer: Uint8Array,
  options: {
    symbolName?: string | undefined;
    busNumber?: number | undefined;
    con?: readonly number[] | undefined;
    nStates?: number | undefined;
    mc?: number | undefined;
    islot?: number | undefined;
    abi?: PsseUsrDllAbi | undefined;
    preferredBase?: bigint | undefined;
  } = {},
): { runner: PsseWasmMachinaDllRunner; instance: PsseLinkedDynamicInstance; exports: string[] } {
  const runner = new PsseWasmMachinaDllRunner(binaryBuffer, {
    ...(options.preferredBase !== undefined ? { preferredBase: options.preferredBase } : {}),
    ...(options.abi !== undefined ? { abi: options.abi } : {}),
  });
  const instance = runner.toDynamicInstance(options);
  return { runner, instance, exports: runner.getExportedSymbols() };
}
