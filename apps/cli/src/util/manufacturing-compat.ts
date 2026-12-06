// SPDX-License-Identifier: AGPL-3.0-or-later

import { validateUmpBinding, type CompatibilityReport } from "@modelscript/manufacturing";
import { MANIFEST_FILENAME, PACKAGES_DIR, parseModelScriptYaml, type ModelScriptManifest } from "@modelscript/runtime";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface InstalledManufacturingCheckResult {
  checked: boolean;
  report?: CompatibilityReport | undefined;
  boundMaterials: string[];
  boundTools: string[];
}

function collectInstalledManifests(packagesRoot: string): Map<string, ModelScriptManifest> {
  const found = new Map<string, ModelScriptManifest>();
  if (!existsSync(packagesRoot)) return found;

  const visitDir = (dirPath: string): void => {
    const yamlPath = path.join(dirPath, MANIFEST_FILENAME);
    if (existsSync(yamlPath)) {
      try {
        const parsed = parseModelScriptYaml(readFileSync(yamlPath, "utf-8"), yamlPath);
        found.set(parsed.name, parsed);
        return;
      } catch {
        // Skip invalid installed manifest
      }
    }
    const pkgJsonPath = path.join(dirPath, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as ModelScriptManifest;
        if (typeof parsed.name === "string" && parsed.manufacturing) {
          found.set(parsed.name, parsed);
        }
      } catch {
        // Ignore malformed package.json
      }
    }
  };

  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(packagesRoot, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of readdirSync(full, { withFileTypes: true })) {
        if (scoped.isDirectory()) {
          visitDir(path.join(full, scoped.name));
        }
      }
    } else {
      visitDir(full);
    }
  }

  return found;
}

/**
 * Checks whether the current project's `modelscript.yaml` declares a UMP with
 * `manufacturing.requires`, resolves bound material/tool manifests from `.modelscript/packages/`,
 * and runs `@modelscript/manufacturing` compatibility + SHACL validation.
 */
export function validateInstalledManufacturingBindings(projectDir: string): InstalledManufacturingCheckResult {
  const manifestPath = path.join(projectDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    return { checked: false, boundMaterials: [], boundTools: [] };
  }

  let rootManifest: ModelScriptManifest;
  try {
    rootManifest = parseModelScriptYaml(readFileSync(manifestPath, "utf-8"), manifestPath);
  } catch {
    return { checked: false, boundMaterials: [], boundTools: [] };
  }

  const mfg = rootManifest.manufacturing;
  if (!mfg || mfg.kind !== "ump" || !mfg.requires || Object.keys(mfg.requires).length === 0) {
    return { checked: false, boundMaterials: [], boundTools: [] };
  }

  const installed = collectInstalledManifests(path.join(projectDir, PACKAGES_DIR));
  const declaredDeps = new Set(Object.keys(rootManifest.dependencies ?? {}));
  const materials: Record<string, ModelScriptManifest> = {};
  const tools: Record<string, ModelScriptManifest> = {};

  const candidates = Array.from(installed.values()).filter((m) => declaredDeps.size === 0 || declaredDeps.has(m.name));

  for (const [slot, req] of Object.entries(mfg.requires)) {
    const match =
      candidates.find((m) => m.manufacturing?.kind === req.kind && m.name.toLowerCase().includes(slot.toLowerCase())) ??
      candidates.find((m) => m.manufacturing?.kind === req.kind);
    if (!match) continue;
    if (req.kind === "material") {
      materials[slot] = match;
    } else if (req.kind === "tool") {
      tools[slot] = match;
    }
  }

  const report = validateUmpBinding({
    ump: rootManifest,
    materials,
    tools,
  });

  return {
    checked: true,
    report,
    boundMaterials: Object.values(materials).map((m) => m.name),
    boundTools: Object.values(tools).map((t) => t.name),
  };
}

/** Runs `validateInstalledManufacturingBindings` and prints a concise summary if applicable. */
export function logInstalledManufacturingBindings(projectDir: string): void {
  const mfgCheck = validateInstalledManufacturingBindings(projectDir);
  if (!mfgCheck.checked || !mfgCheck.report) return;
  if (mfgCheck.report.valid) {
    console.log(
      `🏭 Verified UMP compatibility (${mfgCheck.boundMaterials.length} material(s), ${mfgCheck.boundTools.length} tool(s), ${mfgCheck.report.projectedAxiomCount} ontology axioms).`,
    );
  } else {
    console.warn("⚠ UMP compatibility diagnostics detected:");
    for (const diag of mfgCheck.report.diagnostics) {
      console.warn(`  [${diag.code}] ${diag.message}`);
    }
  }
}
