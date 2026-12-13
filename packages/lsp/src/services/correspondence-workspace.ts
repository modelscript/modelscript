// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TGGRuleOptions } from "@modelscript/dsl";
import {
  evaluateWorkspaceCorrespondences,
  UnifiedWorkspace,
  type CorrespondenceCoordinatorReport,
  type LanguageDefinitionLike,
  type VariantBudgetSpec,
} from "@modelscript/runtime";

interface LoadedLanguageBundle {
  languages: Map<string, LanguageDefinitionLike>;
  rules: TGGRuleOptions[];
}

let cachedBundlePromise: Promise<LoadedLanguageBundle> | null = null;

/**
 * Resolves the canonical language id for a cross-language correspondence file path.
 * Compound extensions such as `.wireviz.yml` are matched before `.yml`.
 */
export function detectCorrespondenceLanguage(filePath: string): string | undefined {
  const lower = filePath.toLowerCase().replace(/\\/g, "/");
  if (lower.endsWith(".wireviz.yml") || lower.endsWith(".wv.yml")) return "wireviz";
  if (lower.endsWith(".dbc")) return "can-dbc";
  if (lower.endsWith(".arxml")) return "autosar";
  if (
    lower.endsWith(".kicad_sch") ||
    lower.endsWith(".kicad_pcb") ||
    lower.endsWith(".kicad_sym") ||
    lower.endsWith(".kicad_mod")
  ) {
    return "kicad";
  }
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (lower.endsWith(".kbl")) return "kbl";
  if (lower.endsWith(".vec")) return "vec";
  if (lower.endsWith(".ldf")) return "lin-ldf";
  if (lower.endsWith(".a2l")) return "a2l";
  return undefined;
}

export function isVariantBudgetFile(filePath: string): boolean {
  const lower = filePath.toLowerCase().replace(/\\/g, "/");
  return lower === "bom_variants.json" || lower.endsWith("/bom_variants.json") || lower.endsWith(".variants.json");
}

export function isCorrespondenceWorkspaceFile(filePath: string): boolean {
  return detectCorrespondenceLanguage(filePath) !== undefined || isVariantBudgetFile(filePath);
}

function isVariantBudgetSpec(val: unknown): val is VariantBudgetSpec {
  if (!val || typeof val !== "object") return false;
  const obj = val as Record<string, unknown>;
  return Array.isArray(obj["features"]) && Array.isArray(obj["branches"]);
}

async function tryImportModule<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch {
    return null;
  }
}

async function loadCorrespondenceLanguages(): Promise<LoadedLanguageBundle> {
  if (cachedBundlePromise) return cachedBundlePromise;
  cachedBundlePromise = (async () => {
    const languages = new Map<string, LanguageDefinitionLike>();
    const rules: TGGRuleOptions[] = [];

    const [canDbcMod, autosarMod, kicadMod, cMod, wirevizMod, kblMod, vecMod, linLdfMod, a2lMod] = await Promise.all([
      tryImportModule(() => import("@modelscript/can-dbc")),
      tryImportModule(() => import("@modelscript/autosar")),
      tryImportModule(() => import("@modelscript/kicad")),
      tryImportModule(() => import("@modelscript/c")),
      tryImportModule(() => import("@modelscript/wireviz")),
      tryImportModule(() => import("@modelscript/kbl")),
      tryImportModule(() => import("@modelscript/vec")),
      tryImportModule(() => import("@modelscript/lin-ldf")),
      tryImportModule(() => import("@modelscript/a2l")),
    ]);

    const candidates: Array<[string, LanguageDefinitionLike | undefined, readonly TGGRuleOptions[] | undefined]> = [
      ["can-dbc", canDbcMod?.canDbcLanguage as LanguageDefinitionLike | undefined, undefined],
      ["autosar", autosarMod?.autosarLanguage as LanguageDefinitionLike | undefined, undefined],
      ["kicad", kicadMod?.kicadLanguage as LanguageDefinitionLike | undefined, undefined],
      ["c", cMod?.cLanguage as LanguageDefinitionLike | undefined, undefined],
      ["wireviz", wirevizMod?.wirevizLanguage as LanguageDefinitionLike | undefined, wirevizMod?.wirevizTggRules],
      ["kbl", kblMod?.kblLanguage as LanguageDefinitionLike | undefined, undefined],
      ["vec", vecMod?.vecLanguage as LanguageDefinitionLike | undefined, undefined],
      ["lin-ldf", linLdfMod?.linLdfLanguage as LanguageDefinitionLike | undefined, undefined],
      ["a2l", a2lMod?.a2lLanguage as LanguageDefinitionLike | undefined, undefined],
    ];

    for (const [id, def, modRules] of candidates) {
      if (def) languages.set(id, def);
      if (Array.isArray(modRules)) rules.push(...modRules);
    }

    return { languages, rules };
  })();
  return cachedBundlePromise;
}

/**
 * Indexes workspace artifacts through their real language CST/AST indexers into a
 * `UnifiedWorkspace` and evaluates domain-agnostic cross-language correspondences.
 */
export async function evaluateFilesWithLanguageIndexers(
  files: ReadonlyArray<{ path: string; content: string }>,
  options?: {
    variant?: string | undefined;
    rules?: readonly TGGRuleOptions[] | undefined;
  },
): Promise<CorrespondenceCoordinatorReport> {
  const bundle = await loadCorrespondenceLanguages();
  const ws = new UnifiedWorkspace();
  for (const [langId, langDef] of bundle.languages) {
    ws.registerLanguage(langDef, langId);
  }

  const sourceTexts = new Map<string, string>();
  const variantSpecs: Array<{ filePath: string; spec: VariantBudgetSpec }> = [];

  for (const file of files) {
    sourceTexts.set(file.path, file.content);
    if (isVariantBudgetFile(file.path)) {
      try {
        const parsed: unknown = JSON.parse(file.content);
        if (isVariantBudgetSpec(parsed)) {
          variantSpecs.push({ filePath: file.path, spec: parsed });
        }
      } catch {
        // Malformed variant spec is ignored so valid files still index cleanly
      }
      continue;
    }

    const langId = detectCorrespondenceLanguage(file.path);
    if (langId && bundle.languages.has(langId)) {
      ws.indexDocumentText(file.path, file.content, langId);
    }
  }

  const combinedRules = [...bundle.rules, ...(options?.rules ?? [])];
  const symbolIndex = ws.getIndex({ eager: true });

  return evaluateWorkspaceCorrespondences(symbolIndex, {
    variant: options?.variant,
    variantSpecs,
    sourceTexts,
    rules: combinedRules.length > 0 ? combinedRules : undefined,
  });
}
