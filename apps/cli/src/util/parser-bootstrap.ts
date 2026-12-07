// SPDX-License-Identifier: AGPL-3.0-or-later

import { Context } from "@modelscript/modelica/context";
import { createWasmParser } from "@modelscript/modelica/parser";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export type ModelicaParserBundle = Awaited<ReturnType<typeof createWasmParser>>;

let pendingBootstrap: Promise<ModelicaParserBundle> | null = null;

/**
 * Resolves the Modelica WASM parser tables binary (`@modelscript/modelica/parser.tables.bin`),
 * falling back to `dist/parser.tables.bin` in workspace or monorepo layouts.
 */
function resolveModelicaTablesPath(): string {
  const specifiers = ["@modelscript/modelica/parser.tables.bin", "@modelscript/modelica/dist/parser.tables.bin"];
  for (const spec of specifiers) {
    try {
      const resolved = require.resolve(spec);
      if (fs.existsSync(resolved)) return resolved;
    } catch {
      // Fall through to next candidate
    }
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const monorepoFallback = path.resolve(__dirname, "../../../../languages/modelica/dist/parser.tables.bin");
  if (fs.existsSync(monorepoFallback)) {
    return monorepoFallback;
  }

  throw new Error(
    "Unable to resolve Modelica WASM parser tables (@modelscript/modelica/parser.tables.bin or dist/parser.tables.bin).",
  );
}

/**
 * Lazily instantiates and memoizes the Modelica WASM GLR parser bundle (`parser` and `facade`),
 * registering `.mo` globally on `Context`. Concurrent callers share the in-flight promise, and
 * failures reset the memoized state so subsequent calls can retry.
 */
export function getModelicaParser(): Promise<ModelicaParserBundle> {
  if (!pendingBootstrap) {
    pendingBootstrap = (async () => {
      const wasmPath = resolveModelicaTablesPath();
      const bundle = await createWasmParser(wasmPath);
      Context.registerParser(".mo", bundle.parser as unknown as Parameters<typeof Context.registerParser>[1]);
      return bundle;
    })().catch((err: unknown) => {
      pendingBootstrap = null;
      throw err;
    });
  }
  return pendingBootstrap;
}

/**
 * Ensures the Modelica WASM GLR parser is loaded and registered for `.mo` on `Context`.
 * Memoized across concurrent and sequential calls; resets on error.
 */
export async function ensureModelicaParser(): Promise<void> {
  await getModelicaParser();
}
