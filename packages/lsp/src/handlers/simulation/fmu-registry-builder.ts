// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DefaultFmuSubsystem,
  FmuSubsystemRegistry,
  type DAEBuilder,
  type FmuInstanceMetadata,
  type FmuSubsystem,
} from "@modelscript/runtime";
import type { LspContext } from "../../lsp-context.js";

/**
 * Look up stored `.fmu` archive bytes in `context.state.fmuArchives` for a given
 * Modelica `__ModelScript_fmuPath` annotation value.
 */
export function resolveFmuArchiveBytes(context: LspContext, fmuPath: string): Uint8Array | undefined {
  const store = context.state.fmuArchives;
  if (!store || store.size === 0 || !fmuPath) return undefined;

  const normalized = fmuPath
    .trim()
    .replace(/^modelica:\/\//i, "")
    .replace(/^[./\\]+/, "")
    .replace(/\\/g, "/");
  const basename = normalized.split("/").pop() ?? normalized;
  const stem = basename.replace(/\.fmu$/i, "");

  const candidates = [
    fmuPath.trim(),
    normalized,
    normalized.toLowerCase(),
    basename,
    basename.toLowerCase(),
    stem,
    stem.toLowerCase(),
    `${stem}.fmu`,
    `${stem}.fmu`.toLowerCase(),
  ];

  for (const key of candidates) {
    const hit = store.get(key);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Build an `FmuSubsystemRegistry` and synchronous `fmuLoader` for any FMU
 * black-box instances present on `arena.extensionMetadata.fmuInstances`.
 */
export async function buildFmuRegistryForArena(
  context: LspContext,
  arena: DAEBuilder,
): Promise<{
  fmuRegistry?: FmuSubsystemRegistry | undefined;
  fmuLoader?: ((fmuPath: string, instance: FmuInstanceMetadata) => FmuSubsystem) | undefined;
}> {
  const fmuInstances = arena.extensionMetadata?.["fmuInstances"] as FmuInstanceMetadata[] | undefined;
  if (!Array.isArray(fmuInstances) || fmuInstances.length === 0) {
    return {};
  }

  const { createArchiveFmuSubsystem, createArchiveFmuSubsystemSync } = await import("@modelscript/exchange/fmu");
  const fmuRegistry = new FmuSubsystemRegistry();

  for (const inst of fmuInstances) {
    if (fmuRegistry.has(inst.instanceName)) continue;
    const bytes = resolveFmuArchiveBytes(context, inst.fmuPath);
    if (bytes) {
      try {
        const sub = await createArchiveFmuSubsystem(bytes, inst);
        fmuRegistry.register(inst.instanceName, sub);
        context.connection.console.info(
          `[fmu-sim] Loaded '${inst.instanceName || inst.fmuPath}' via backend '${sub.backend}'`,
        );
        continue;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        context.connection.console.warn(`[fmu-sim] Failed to instantiate FMU '${inst.fmuPath}': ${msg}`);
      }
    }
    fmuRegistry.register(
      inst.instanceName,
      new DefaultFmuSubsystem(inst.instanceName || "fmu", inst.inputs, inst.outputs, inst.parameters),
    );
  }

  const fmuLoader = (fmuPath: string, instance: FmuInstanceMetadata): FmuSubsystem => {
    const bytes = resolveFmuArchiveBytes(context, fmuPath);
    if (bytes) {
      try {
        return createArchiveFmuSubsystemSync(bytes, instance);
      } catch {
        // Fallback below
      }
    }
    return new DefaultFmuSubsystem(
      instance.instanceName || "fmu",
      instance.inputs,
      instance.outputs,
      instance.parameters,
    );
  };

  return { fmuRegistry, fmuLoader };
}
