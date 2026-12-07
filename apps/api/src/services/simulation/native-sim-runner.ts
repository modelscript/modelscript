// SPDX-License-Identifier: AGPL-3.0-or-later

import { generateFmu, generateSimulationC } from "@modelscript/exchange/fmu";
import { Context } from "@modelscript/modelica";
import { createWasmParser } from "@modelscript/modelica/parser";
import { foldArenaConstants, scalarizeArena, type DAEBuilder } from "@modelscript/runtime";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NodeFileSystem } from "../../util/filesystem.js";
import { logger } from "../../util/logger.js";

let wasmParserInitialized = false;

export async function ensureModelicaParser(): Promise<void> {
  if (wasmParserInitialized) return;
  const require = createRequire(import.meta.url);
  const modelicaWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser } = await createWasmParser(modelicaWasmPath);
  Context.registerParser(".mo", parser as unknown as Parameters<typeof Context.registerParser>[1]);
  wasmParserInitialized = true;
}

export interface NativeSimSpec {
  modelName: string;
  sourceFiles: string[];
  libraryPaths?: string[] | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  stepSize?: number | undefined;
  numberOfIntervals?: number | undefined;
  solver?: "rk4" | "cvode" | undefined;
  tolerance?: number | undefined;
}

export interface NativeSimPrepResult {
  cFile: string;
  runScript: string;
  fileNamePrefix: string;
  csvFile: string;
  arena: DAEBuilder;
}

function collectAllowedSimRoots(realWorkDir: string): string[] {
  const candidates: string[] = [realWorkDir];
  for (const envKey of ["DATA_DIR", "STORAGE_DIR", "LIBRARIES_DIR"]) {
    const val = process.env[envKey];
    if (val && val.trim()) {
      candidates.push(path.resolve(val.trim()));
    }
  }
  candidates.push(
    path.resolve(process.cwd(), "data", "libraries"),
    path.resolve(process.cwd(), "data", "storage"),
    path.resolve(import.meta.dirname, "../../../../data/libraries"),
    path.resolve(import.meta.dirname, "../../../../data/storage"),
  );

  const realRoots = new Set<string>([realWorkDir]);
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        realRoots.add(fs.realpathSync(cand));
      }
    } catch {
      // Ignore inaccessible candidate root
    }
  }
  return Array.from(realRoots);
}

function assertContainedSimInputPath(
  inputPath: string,
  baseWorkDir: string,
  allowedRealRoots: readonly string[],
  label: string,
): string | null {
  if (typeof inputPath !== "string" || !inputPath.trim() || inputPath.includes("\0")) {
    throw new Error(`Invalid simulation ${label} path`);
  }
  const resolved = path.resolve(baseWorkDir, inputPath);

  // Check nearest existing ancestor even if target does not exist yet
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!fs.existsSync(probe)) {
    throw new Error(`Simulation ${label} path escapes allowed roots: ${inputPath}`);
  }
  const realProbe = fs.realpathSync(probe);
  const probeAllowed = allowedRealRoots.some(
    (root) => realProbe === root || realProbe.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
  );
  if (!probeAllowed) {
    throw new Error(`Simulation ${label} path escapes allowed roots: ${inputPath}`);
  }

  if (!fs.existsSync(resolved)) {
    return null;
  }
  const realTarget = fs.realpathSync(resolved);
  const targetAllowed = allowedRealRoots.some(
    (root) => realTarget === root || realTarget.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
  );
  if (!targetAllowed) {
    throw new Error(`Simulation ${label} path resolves outside allowed roots: ${inputPath}`);
  }
  return realTarget;
}

/**
 * Prepares native C simulation files (standalone chunked C source and runner script)
 * inside the given working directory.
 */
export async function prepareNativeSimulation(
  workingDir: string,
  spec: NativeSimSpec,
): Promise<NativeSimPrepResult | null> {
  try {
    await ensureModelicaParser();

    const resolvedWorkDir = path.resolve(workingDir);
    fs.mkdirSync(resolvedWorkDir, { recursive: true });
    const realWorkDir = fs.realpathSync(resolvedWorkDir);
    const allowedRoots = collectAllowedSimRoots(realWorkDir);

    const context = Context.createBatch(new NodeFileSystem());

    // Add library paths
    if (spec.libraryPaths) {
      for (const libPath of spec.libraryPaths) {
        const safeLibPath = assertContainedSimInputPath(libPath, realWorkDir, allowedRoots, "library");
        if (safeLibPath) {
          await context.addLibrary(safeLibPath);
        }
      }
    }

    // Add source files
    for (const src of spec.sourceFiles) {
      const safeSrcPath = assertContainedSimInputPath(src, realWorkDir, allowedRoots, "source");
      if (safeSrcPath) {
        await context.addLibrary(safeSrcPath);
      }
    }

    // Flatten model
    let arena = context.flattenArena(spec.modelName);
    if (!arena) return null;

    // Scalarize arrays if needed
    let hasArrays = false;
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.getVarShape(i).length > 0) {
        hasArrays = true;
        break;
      }
    }
    if (hasArrays) {
      arena = scalarizeArena(arena);
      foldArenaConstants(arena);
    }

    const fileNamePrefix = spec.modelName.replace(/[^a-zA-Z0-9_]/g, "_") || "model";
    const fmuResult = generateFmu(arena, {
      modelIdentifier: fileNamePrefix,
      generationTool: "ModelScript Cloud HPC",
    });

    const startTime = spec.startTime ?? 0.0;
    const stopTime = spec.stopTime ?? 1.0;
    const stepSize =
      spec.stepSize ?? (spec.numberOfIntervals ? (stopTime - startTime) / spec.numberOfIntervals : 0.002);

    const cSource = generateSimulationC(arena, fmuResult, {
      modelIdentifier: fileNamePrefix,
      startTime,
      stopTime,
      stepSize,
      quiet: false,
      solver: spec.solver ?? "rk4",
      tolerance: spec.tolerance ?? 1e-6,
    });

    const cFile = path.resolve(resolvedWorkDir, `${fileNamePrefix}_sim.c`);
    const binFile = path.resolve(resolvedWorkDir, `${fileNamePrefix}_sim`);
    const csvFile = path.resolve(resolvedWorkDir, `${fileNamePrefix}_res.csv`);
    const runScript = path.resolve(resolvedWorkDir, `run_${fileNamePrefix}.sh`);
    if (
      !cFile.startsWith(resolvedWorkDir + path.sep) ||
      !binFile.startsWith(resolvedWorkDir + path.sep) ||
      !csvFile.startsWith(resolvedWorkDir + path.sep) ||
      !runScript.startsWith(resolvedWorkDir + path.sep)
    ) {
      throw new Error("Invalid simulation output path outside working directory");
    }

    fs.writeFileSync(cFile, cSource, "utf8");

    const rawCc = process.env["CC"] ?? "gcc";
    const cc = /^[a-zA-Z0-9_./+-]+$/.test(rawCc) ? rawCc : "gcc";
    const shellQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
    const scriptContent = `#!/bin/bash
set -e
${shellQuote(cc)} -O3 -fno-math-errno -w ${shellQuote(cFile)} -o ${shellQuote(binFile)} -lm
${shellQuote(binFile)} > ${shellQuote(csvFile)}
`;
    fs.writeFileSync(runScript, scriptContent, { mode: 0o755, encoding: "utf8" });

    return {
      cFile,
      runScript,
      fileNamePrefix,
      csvFile,
      arena,
    };
  } catch (err) {
    logger.error("Native ModelScript simulation prep failed, falling back", { error: err });
    return null;
  }
}
