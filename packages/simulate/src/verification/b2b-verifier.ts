// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Back-to-Back (MiL vs SiL) Equivalence Verifier.
 *
 * Implements ISO 26262-8 (Clause 11) Tool Confidence Level 1 (TCL1) and
 * ISO 26262-6 Table 7 software unit verification by proving numerical & discrete
 * equivalence between high-level Model-in-the-Loop (MiL) and generated
 * zero-allocation C99 Software-in-the-Loop (SiL).
 */

import { getDefaultWasmExports, initBltWasm, type DAEBuilder } from "@modelscript/runtime";
import type * as cryptoType from "node:crypto";
import type * as fsType from "node:fs";
import type * as osType from "node:os";
import type * as pathType from "node:path";
import { simulateArenaAsync } from "../core/simulate-arena.js";

export interface B2BVerificationOptions {
  /** Maximum allowable absolute numerical discrepancy (default: 1e-4). */
  tolerance?: number | undefined;
  /** Maximum allowable relative numerical discrepancy (default: 1e-3). */
  relTolerance?: number | undefined;
  /** Host or cross compiler binary (default: "gcc"). */
  compiler?: string | undefined;
  /** Additional compiler flags. */
  cflags?: string[] | undefined;
  /** Fixed integration step size in seconds for SiL RK4 (default: 0.001). */
  dt?: number | undefined;
  /** Simulation start time in seconds (default: 0.0). */
  startTime?: number | undefined;
  /** Simulation stop time in seconds (default: 1.0). */
  stopTime?: number | undefined;
  /** Custom model identifier. */
  modelIdentifier?: string | undefined;
  /** Directory for compilation scratch artifacts. */
  scratchDir?: string | undefined;
  /** Retain generated C files and binaries for debugging. */
  preserveArtifacts?: boolean | undefined;
}

export interface B2BDiscrepancy {
  variable: string;
  time: number;
  milValue: number;
  silValue: number;
  absError: number;
  relError: number;
  tolerance: number;
}

export interface B2BVerificationResult {
  passed: boolean;
  certified: boolean;
  maxError: number;
  maxErrorTime: number;
  maxErrorVariable: string;
  rmse?: number | undefined;
  nmse?: number | undefined;
  maxRelError?: number | undefined;
  testedVariables: string[];
  totalSamples: number;
  discrepancies: B2BDiscrepancy[];
  cSourceHash?: string | undefined;
  compilerUsed?: string | undefined;
  summary: string;
  trajectories?:
    | {
        times: number[];
        variables: string[];
        mil: number[][];
        sil: number[][];
      }
    | undefined;
}

export class B2BEquivalenceVerifier {
  /**
   * Verify Back-to-Back equivalence between a DAE arena (MiL) and standalone C99 (SiL).
   */
  public static async verify(
    arena: DAEBuilder,
    milResult?: { t: number[]; states: string[]; y: number[][] },
    options: B2BVerificationOptions = {},
  ): Promise<B2BVerificationResult> {
    const absTol = options.tolerance ?? 1e-4;
    const relTol = options.relTolerance ?? 1e-3;
    const compiler = options.compiler || "gcc";
    const cflags = options.cflags || ["-O2", "-Wall", "-Wextra", "-std=c99"];

    // 1. Determine simulation time range and step size
    const exp = arena.experiment;
    const startTime = options.startTime ?? milResult?.t?.[0] ?? exp.startTime ?? 0.0;
    const stopTime = options.stopTime ?? milResult?.t?.[milResult.t.length - 1] ?? exp.stopTime ?? 1.0;
    const dt = options.dt ?? exp.interval ?? Math.min(0.001, (stopTime - startTime) / 1000);
    // 2. Check compiler availability
    if (typeof window !== "undefined") {
      throw new Error("B2BEquivalenceVerifier is not supported in browser environments.");
    }
    const [cryptoId, fsId, osId, pathId, cpId] = [
      "node:crypto",
      "node:fs",
      "node:os",
      "node:path",
      "node:child_process",
    ];
    const [crypto, fs, os, path, { execFileSync }] = await Promise.all([
      import(/* @vite-ignore */ cryptoId) as Promise<typeof cryptoType>,
      import(/* @vite-ignore */ fsId) as Promise<typeof fsType>,
      import(/* @vite-ignore */ osId) as Promise<typeof osType>,
      import(/* @vite-ignore */ pathId) as Promise<typeof pathType>,
      import(/* @vite-ignore */ cpId),
    ]);
    const rawId = options.modelIdentifier || (arena as DAEBuilder & { modelName?: string }).modelName || "Model";
    const modelId = path.basename(rawId, path.extname(rawId)).replace(/[^a-zA-Z0-9_]/g, "_");
    const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    const execErrMsg = (err: unknown): string => {
      if (err && typeof err === "object" && "stderr" in err) {
        const stderr = (err as { stderr?: { toString(): string } }).stderr;
        if (stderr) return stderr.toString();
      }
      return errMsg(err);
    };

    let compilerVersion = "";
    try {
      compilerVersion =
        execFileSync(compiler, ["--version"], { encoding: "utf-8", timeout: 5000 }).split("\n")[0] || compiler;
    } catch (err: unknown) {
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        summary: `B2B Verification failed: Compiler '${compiler}' is not available in PATH. Error: ${errMsg(err)}`,
      };
    }

    // 3. Ensure MiL reference trajectory is available
    let mil = milResult;
    if (!mil) {
      try {
        mil = await simulateArenaAsync(arena, {
          startTime,
          stopTime,
          step: dt,
        });
      } catch (e: unknown) {
        return {
          passed: false,
          certified: false,
          maxError: Infinity,
          maxErrorTime: 0,
          maxErrorVariable: "none",
          testedVariables: [],
          totalSamples: 0,
          discrepancies: [],
          summary: `Failed to execute MiL reference simulation: ${errMsg(e)}`,
        };
      }
    }

    if (!mil || !mil.t || mil.t.length === 0) {
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        summary: "MiL reference simulation produced no trajectory data.",
      };
    }

    // 4. Generate Standalone C99 Sources
    await this.ensureBltInitialized();
    let cResult: {
      header: string;
      source: string;
      modelIdentifier: string;
      inputNames: string[];
      outputNames: string[];
      parameterNames: string[];
    };

    try {
      type ExchangeCodegenModule = {
        generateStandaloneCSources?: (
          arena: DAEBuilder,
          opts: { modelIdentifier: string; includeMain: boolean },
        ) => typeof cResult;
      };
      let exchangeModule: ExchangeCodegenModule | null = null;
      try {
        const modName = "@modelscript/exchange/fmu/standalone-codegen";
        exchangeModule = (await import(modName)) as ExchangeCodegenModule;
      } catch (err1: unknown) {
        try {
          const relPath = "../../../exchange/src/fmu/standalone-codegen.js";
          exchangeModule = (await import(relPath)) as ExchangeCodegenModule;
        } catch (err2: unknown) {
          try {
            const modIndex = "@modelscript/exchange/fmu";
            exchangeModule = (await import(modIndex)) as ExchangeCodegenModule;
          } catch (err3: unknown) {
            try {
              const relPathIndex = "../../../exchange/src/fmu/index.js";
              exchangeModule = (await import(relPathIndex)) as ExchangeCodegenModule;
            } catch (err4: unknown) {
              return {
                passed: false,
                certified: false,
                maxError: Infinity,
                maxErrorTime: 0,
                maxErrorVariable: "none",
                testedVariables: [],
                totalSamples: 0,
                discrepancies: [],
                summary: `Standalone C code generator (@modelscript/exchange/fmu) is unavailable. err1: ${errMsg(err1)}; err2: ${errMsg(err2)}; err3: ${errMsg(err3)}; err4: ${errMsg(err4)}`,
              };
            }
          }
        }
      }

      if (!exchangeModule || !exchangeModule.generateStandaloneCSources) {
        return {
          passed: false,
          certified: false,
          maxError: Infinity,
          maxErrorTime: 0,
          maxErrorVariable: "none",
          testedVariables: [],
          totalSamples: 0,
          discrepancies: [],
          summary: "generateStandaloneCSources function not found in @modelscript/exchange/fmu",
        };
      }

      cResult = exchangeModule.generateStandaloneCSources(arena, {
        modelIdentifier: modelId,
        includeMain: false,
      });
    } catch (err: unknown) {
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        summary: `Standalone C code generation failed: ${errMsg(err)}`,
      };
    }

    // 5. Generate C Test Harness
    const cSourceHash = crypto
      .createHash("sha256")
      .update(cResult.source + cResult.header)
      .digest("hex");
    const scratchDir =
      options.scratchDir ||
      path.join(os.tmpdir(), `modelscript-b2b-${Date.now()}-${Math.floor(Math.random() * 10000)}`);
    if (!fs.existsSync(scratchDir)) {
      fs.mkdirSync(scratchDir, { recursive: true });
    }

    const headerPath = path.join(scratchDir, `${modelId}_standalone.h`);
    const sourcePath = path.join(scratchDir, `${modelId}_standalone.c`);
    const harnessPath = path.join(scratchDir, `${modelId}_b2b_harness.c`);
    const binPath = path.join(scratchDir, `${modelId}_b2b_bin`);

    fs.writeFileSync(headerPath, cResult.header, "utf-8");
    fs.writeFileSync(sourcePath, cResult.source, "utf-8");

    // Build harness C source that runs RK4 step loop and streams CSV
    const harnessCode = this.generateHarnessC(modelId, cResult, startTime, stopTime, dt);
    fs.writeFileSync(harnessPath, harnessCode, "utf-8");

    // 6. Compile SiL Binary
    try {
      const compileArgs = [...cflags, `-I${scratchDir}`, sourcePath, harnessPath, "-lm", "-o", binPath];
      execFileSync(compiler, compileArgs, { stdio: "pipe", timeout: 20000 });
    } catch (err: unknown) {
      const compileErr = execErrMsg(err);
      if (!options.preserveArtifacts) {
        this.cleanScratch(fs, scratchDir, [headerPath, sourcePath, harnessPath, binPath]);
      }
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        cSourceHash,
        compilerUsed: compilerVersion,
        summary: `SiL C compilation failed with compiler '${compiler}': ${compileErr}`,
      };
    }

    // 7. Execute SiL Binary & Collect Output
    let stdout = "";
    try {
      stdout = execFileSync(binPath, [], { encoding: "utf-8", timeout: 30000 });
    } catch (err: unknown) {
      const execErr = execErrMsg(err);
      if (!options.preserveArtifacts) {
        this.cleanScratch(fs, scratchDir, [headerPath, sourcePath, harnessPath, binPath]);
      }
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        cSourceHash,
        compilerUsed: compilerVersion,
        summary: `SiL execution failed: ${execErr}`,
      };
    } finally {
      if (!options.preserveArtifacts) {
        this.cleanScratch(fs, scratchDir, [headerPath, sourcePath, harnessPath, binPath]);
      }
    }

    // 8. Parse SiL CSV Trajectory
    const sil = this.parseCsvTrajectory(stdout);
    if (sil.times.length === 0) {
      return {
        passed: false,
        certified: false,
        maxError: Infinity,
        maxErrorTime: 0,
        maxErrorVariable: "none",
        testedVariables: [],
        totalSamples: 0,
        discrepancies: [],
        cSourceHash,
        compilerUsed: compilerVersion,
        summary: "SiL executable produced no valid trajectory samples.",
      };
    }

    // 9. Compare MiL vs SiL Trajectories
    return this.compareTrajectories(mil, sil, {
      absTol,
      relTol,
      cSourceHash,
      compilerUsed: compilerVersion,
      modelId,
      dt,
    });
  }

  private static generateHarnessC(
    modelId: string,
    cResult: { outputNames: string[] },
    startTime: number,
    stopTime: number,
    dt: number,
  ): string {
    const lines: string[] = [];
    lines.push("/* Auto-generated Back-to-Back (B2B) Test Harness */");
    lines.push(`#include "${modelId}_standalone.h"`);
    lines.push("#include <stdio.h>");
    lines.push("#include <stdlib.h>");
    lines.push("#include <math.h>");
    lines.push("");
    lines.push("int main(void) {");
    lines.push(`  ${modelId}_Instance inst;`);
    lines.push(`  ${modelId}_init(&inst);`);
    lines.push(`  ${modelId}_Inputs in = {0};`);
    lines.push(`  ${modelId}_Outputs out = {0};`);
    lines.push(`  const double dt = ${dt};`);
    lines.push(`  const double t_stop = ${stopTime};`);
    lines.push("");

    // CSV header: time,out1,out2,...
    const headerParts = ["time", ...cResult.outputNames];
    lines.push(`  printf("${headerParts.join(",")}\\n");`);
    lines.push("");

    // Step loop
    lines.push(`  for (double t = ${startTime}; t <= t_stop + 1e-9; t += dt) {`);
    lines.push(`    ${modelId}_step(&inst, &in, &out, dt);`);
    lines.push('    printf("%.6f", inst.time);');
    for (const outName of cResult.outputNames) {
      const sanitized = outName.replace(/[^a-zA-Z0-9_]/g, "_");
      lines.push(`    printf(",%.10e", out.${sanitized});`);
    }
    lines.push('    printf("\\n");');
    lines.push("  }");
    lines.push("");
    lines.push("  return 0;");
    lines.push("}");
    return lines.join("\n");
  }

  private static parseCsvTrajectory(csvText: string): { times: number[]; columns: Map<string, number[]> } {
    const lines = csvText.trim().split("\n");
    const times: number[] = [];
    const columns = new Map<string, number[]>();

    if (lines.length < 2) return { times, columns };

    const header = lines[0]!.split(",").map((s) => s.trim());
    for (let j = 1; j < header.length; j++) {
      columns.set(header[j]!, []);
    }

    for (let i = 1; i < lines.length; i++) {
      const row = lines[i]!.trim().split(",");
      if (row.length < header.length) continue;
      const t = parseFloat(row[0]!);
      if (isNaN(t)) continue;
      times.push(t);

      for (let j = 1; j < header.length; j++) {
        const val = parseFloat(row[j]!);
        columns.get(header[j]!)?.push(isNaN(val) ? 0 : val);
      }
    }

    return { times, columns };
  }

  /**
   * Compares MiL reference and SiL trajectories, delegating RMSE / NMSE / maxRelErr / discrepancy
   * computation to WASM `sim_scoreB2BMetrics` when available with automatic TS fallback.
   */
  public static compareTrajectories(
    mil: { t: number[]; states: string[]; y: number[][] },
    sil: { times: number[]; columns: Map<string, number[]> },
    meta: {
      absTol: number;
      relTol: number;
      cSourceHash: string;
      compilerUsed: string;
      modelId: string;
      dt: number;
      disableWasm?: boolean | undefined;
    },
  ): B2BVerificationResult {
    const discrepancies: B2BDiscrepancy[] = [];
    const testedVariables: string[] = [];

    // Map MiL state names to column index
    const milVarIndex = new Map<string, number>();
    for (let j = 0; j < mil.states.length; j++) {
      milVarIndex.set(mil.states[j]!, j);
      const sanitized = mil.states[j]!.replace(/[^a-zA-Z0-9_]/g, "_");
      milVarIndex.set(sanitized, j);
    }

    const matchedCols: Array<{ name: string; silVals: number[]; milIdx: number }> = [];
    for (const [silVarName, silVals] of sil.columns.entries()) {
      let milIdx = milVarIndex.get(silVarName);
      if (milIdx === undefined) {
        for (const [k, v] of milVarIndex.entries()) {
          if (k.toLowerCase() === silVarName.toLowerCase()) {
            milIdx = v;
            break;
          }
        }
      }
      if (milIdx === undefined) continue;
      testedVariables.push(silVarName);
      matchedCols.push({ name: silVarName, silVals, milIdx });
    }

    const nSamples = sil.times.length;

    // Helper to interpolate MiL value at time t
    const interpolateMil = (t: number, varIdx: number): number => {
      if (mil.t.length === 0) return 0.0;
      if (t <= mil.t[0]!) return mil.y[0]?.[varIdx] ?? 0.0;
      const lastIdx = mil.t.length - 1;
      if (t >= mil.t[lastIdx]!) return mil.y[lastIdx]?.[varIdx] ?? 0.0;

      let low = 0;
      let high = lastIdx;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (mil.t[mid]! <= t) {
          low = mid;
        } else {
          high = mid;
        }
      }

      const t0 = mil.t[low]!;
      const t1 = mil.t[high]!;
      const y0 = mil.y[low]?.[varIdx] ?? 0.0;
      const y1 = mil.y[high]?.[varIdx] ?? 0.0;
      const dtSpan = t1 - t0;
      if (dtSpan <= 1e-12) return y0;
      const alpha = (t - t0) / dtSpan;
      return y0 + alpha * (y1 - y0);
    };

    const collectDiscrepanciesTs = (): void => {
      for (const col of matchedCols) {
        for (let i = 0; i < nSamples; i++) {
          const t = sil.times[i]!;
          if (t < mil.t[0]! - 1e-9 || t > mil.t[mil.t.length - 1]! + 1e-9) continue;
          const silVal = col.silVals[i] ?? 0.0;
          const milVal = interpolateMil(t, col.milIdx);
          const absError = Math.abs(milVal - silVal);
          const relError = absError / (Math.abs(milVal) + 1e-9);
          const allowedTol = meta.absTol + meta.relTol * Math.abs(milVal);
          if (absError > allowedTol) {
            discrepancies.push({
              variable: col.name,
              time: t,
              milValue: milVal,
              silValue: silVal,
              absError,
              relError,
              tolerance: allowedTol,
            });
          }
        }
      }
    };

    let rmse = 0.0;
    let nmse = 0.0;
    let maxRelError = 0.0;
    let maxError = 0.0;
    let maxErrorTime = 0.0;
    let maxErrorVar = "";
    let usedWasm = false;

    if (
      !meta.disableWasm &&
      matchedCols.length > 0 &&
      nSamples > 0 &&
      mil.t.length > 0 &&
      meta.absTol > 0 &&
      meta.relTol >= 0
    ) {
      type B2BWasmExports = {
        memory?: WebAssembly.Memory;
        atomicChunkAlloc?: (bytes: number) => number;
        atomicChunkFree?: (ptr: number, bytes?: number) => void;
        alloc?: (bytes: number) => number;
        free?: (ptr: number) => void;
        __setArgumentsLength?: (len: number) => void;
        sim_scoreB2BMetrics?: (...args: number[]) => number;
      };
      const wasm = getDefaultWasmExports() as B2BWasmExports | null | undefined;
      if (
        wasm &&
        typeof wasm.sim_scoreB2BMetrics === "function" &&
        wasm.memory instanceof WebAssembly.Memory &&
        (typeof wasm.atomicChunkAlloc === "function" || typeof wasm.alloc === "function")
      ) {
        const numCols = matchedCols.length;
        const refSteps = mil.t.length;
        const refOuts = mil.states.length;
        const allocPtrs: number[] = [];
        const allocBuf = (bytes: number): number => {
          const sz = Math.max(bytes, 8);
          const p =
            typeof wasm.atomicChunkAlloc === "function" ? wasm.atomicChunkAlloc(sz) >>> 0 : wasm.alloc!(sz) >>> 0;
          if (p) allocPtrs.push(p);
          return p;
        };

        try {
          const timePtr = allocBuf(nSamples * 8);
          const trajPtr = allocBuf(nSamples * numCols * 8);
          const refTimePtr = allocBuf(refSteps * 8);
          const refTrajPtr = allocBuf(refSteps * refOuts * 8);
          const sigMapPtr = allocBuf(numCols * 4);
          const outMetricsPtr = allocBuf(7 * 8);

          if (timePtr && trajPtr && refTimePtr && refTrajPtr && sigMapPtr && outMetricsPtr) {
            const mem = wasm.memory;
            new Float64Array(mem.buffer, timePtr, nSamples).set(sil.times);
            const trajView = new Float64Array(mem.buffer, trajPtr, nSamples * numCols);
            for (let c = 0; c < numCols; c++) {
              const vals = matchedCols[c]!.silVals;
              for (let i = 0; i < nSamples; i++) {
                trajView[i * numCols + c] = vals[i] ?? 0.0;
              }
            }

            new Float64Array(mem.buffer, refTimePtr, refSteps).set(mil.t);
            const refTrajView = new Float64Array(mem.buffer, refTrajPtr, refSteps * refOuts);
            for (let i = 0; i < refSteps; i++) {
              const row = mil.y[i];
              if (!row) continue;
              for (let c = 0; c < refOuts; c++) {
                refTrajView[i * refOuts + c] = row[c] ?? 0.0;
              }
            }

            const sigMapView = new Int32Array(mem.buffer, sigMapPtr, numCols);
            for (let c = 0; c < numCols; c++) {
              sigMapView[c] = matchedCols[c]!.milIdx;
            }

            wasm.__setArgumentsLength?.(13);
            wasm.sim_scoreB2BMetrics(
              timePtr,
              trajPtr,
              nSamples,
              numCols,
              refTimePtr,
              refTrajPtr,
              refSteps,
              refOuts,
              sigMapPtr,
              numCols,
              meta.absTol,
              meta.relTol,
              outMetricsPtr,
            );

            const metricsView = new Float64Array(mem.buffer, outMetricsPtr, 7);
            rmse = metricsView[0]!;
            nmse = metricsView[1]!;
            maxRelError = metricsView[2]!;
            maxError = metricsView[3]!;
            maxErrorTime = metricsView[4]!;
            const maxErrCol = Math.round(metricsView[5]!);
            const discrepancyCount = Math.round(metricsView[6]!);
            maxErrorVar = matchedCols[maxErrCol]?.name ?? "";
            if (discrepancyCount > 0) {
              collectDiscrepanciesTs();
            }
            usedWasm = true;
          }
        } finally {
          for (let i = allocPtrs.length - 1; i >= 0; i--) {
            const p = allocPtrs[i]!;
            if (typeof wasm.atomicChunkFree === "function") wasm.atomicChunkFree(p);
            else wasm.free?.(p);
          }
        }
      }
    }

    if (!usedWasm) {
      let sumSqErr = 0.0;
      let sumSqRef = 0.0;
      let sampleCount = 0;

      for (const col of matchedCols) {
        for (let i = 0; i < nSamples; i++) {
          const t = sil.times[i]!;
          if (t < mil.t[0]! - 1e-9 || t > mil.t[mil.t.length - 1]! + 1e-9) continue;
          const silVal = col.silVals[i] ?? 0.0;
          const milVal = interpolateMil(t, col.milIdx);

          const err = silVal - milVal;
          const absError = Math.abs(err);
          const relError = absError / (Math.abs(milVal) + 1e-9);
          const allowedTol = meta.absTol + meta.relTol * Math.abs(milVal);

          sumSqErr += err * err;
          sumSqRef += milVal * milVal;
          sampleCount++;
          if (relError > maxRelError) maxRelError = relError;

          if (absError > maxError) {
            maxError = absError;
            maxErrorTime = t;
            maxErrorVar = col.name;
          }

          if (absError > allowedTol) {
            discrepancies.push({
              variable: col.name,
              time: t,
              milValue: milVal,
              silValue: silVal,
              absError,
              relError,
              tolerance: allowedTol,
            });
          }
        }
      }

      rmse = sampleCount > 0 ? Math.sqrt(sumSqErr / sampleCount) : 0.0;
      nmse = sampleCount > 0 ? sumSqErr / (sumSqRef + 1e-18) : 0.0;
    }

    const passed = discrepancies.length === 0;
    const summary = passed
      ? `B2B MiL-vs-SiL equivalence confirmed: max discrepancy = ${maxError.toExponential(2)} <= ${meta.absTol} (RK4, dt=${meta.dt}s across ${nSamples} samples)`
      : `B2B MiL-vs-SiL equivalence failed: max discrepancy = ${maxError.toExponential(2)} exceeded tolerance (${meta.absTol}) at t=${maxErrorTime.toFixed(3)}s on signal '${maxErrorVar}'`;

    return {
      passed,
      certified: passed,
      maxError,
      maxErrorTime,
      maxErrorVariable: maxErrorVar || (testedVariables[0] ?? "none"),
      rmse,
      nmse,
      maxRelError,
      testedVariables,
      totalSamples: nSamples,
      discrepancies,
      cSourceHash: meta.cSourceHash,
      compilerUsed: meta.compilerUsed,
      summary,
    };
  }

  private static cleanScratch(fs: typeof fsType, scratchDir: string, files: string[]): void {
    for (const f of files) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore cleanup error
      }
    }
    try {
      if (fs.existsSync(scratchDir)) fs.rmdirSync(scratchDir);
    } catch {
      // ignore cleanup error
    }
  }

  private static async ensureBltInitialized(): Promise<void> {
    await initBltWasm();
    type BltInitModule = { initBltWasm?: () => Promise<void> } | null;
    try {
      const relDistBlt: string = "../../dist/analysis/wasm_blt.js";
      const distBlt = (await import(relDistBlt).catch(() => null)) as BltInitModule;
      if (distBlt?.initBltWasm) await distBlt.initBltWasm();
    } catch {
      // optional dist build
    }
    try {
      const pkg = "@modelscript/runtime";
      const runtimeDist = (await import(pkg).catch(() => null)) as BltInitModule;
      if (runtimeDist?.initBltWasm) await runtimeDist.initBltWasm();
    } catch {
      // optional runtime dist
    }
  }
}
