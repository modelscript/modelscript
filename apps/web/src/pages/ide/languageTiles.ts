// SPDX-License-Identifier: AGPL-3.0-or-later

import { EDITOR_LANGUAGE_MAP } from "@modelscript/editor/workbench/constants";
import { getFileIconPath } from "@modelscript/editor/workbench/util/file-icons";
import { openArtifactInVsCodeWindow } from "../../util/editor-routing";
import {
  HERO_EXAMPLES,
  PINNED_MODELSCRIPT_EDITOR_LANGUAGE_IDS,
  type ModelScriptEditorLanguageOption,
} from "../modelscript-editor/constants";

export type LanguageMaturityTier = "beta" | "alpha" | "pre-alpha";

declare const __LANGUAGE_MATURITY_TIERS__: Record<string, LanguageMaturityTier> | undefined;

export interface ResolvedLanguageStarterWorkspace {
  title: string;
  code: string;
  files: Record<string, string>;
  primaryFile: string;
  dialect: string;
}

const TIER_PRIORITY: Record<LanguageMaturityTier, number> = {
  beta: 0,
  alpha: 1,
  "pre-alpha": 2,
};

const PINNED_INDEX_MAP = new Map<string, number>(PINNED_MODELSCRIPT_EDITOR_LANGUAGE_IDS.map((id, idx) => [id, idx]));

/**
 * Returns the build-time audited maturity tier for a language ID, defaulting to "pre-alpha".
 */
export function getLanguageMaturityTier(langId: string): LanguageMaturityTier {
  const tiers = typeof __LANGUAGE_MATURITY_TIERS__ !== "undefined" ? __LANGUAGE_MATURITY_TIERS__ : undefined;
  return tiers?.[langId.toLowerCase()] ?? "pre-alpha";
}

/**
 * Formats a maturity tier identifier into its user-facing badge label.
 */
export function formatMaturityLabel(tier: LanguageMaturityTier): string {
  switch (tier) {
    case "beta":
      return "Beta";
    case "alpha":
      return "Alpha";
    case "pre-alpha":
      return "Pre-Alpha";
  }
}

/**
 * Builds a clean single-file workspace filename from a starter title and language extension.
 */
function buildStarterFilename(title: string, ext: string): string {
  const normalizedExt = ext.startsWith(".") ? ext : `.${ext}`;
  const trimmedTitle = title.trim();
  if (trimmedTitle.toLowerCase().endsWith(normalizedExt.toLowerCase())) {
    const cleaned = trimmedTitle.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
    if (cleaned) return cleaned;
  }
  const stem = trimmedTitle
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${stem || "Main"}${normalizedExt}`;
}

/**
 * Resolves the starter files and code for a language using the same HERO_EXAMPLES + EDITOR_LANGUAGE_MAP
 * pipeline as the landing page ModelScript editor.
 */
export function resolveLanguageStarterWorkspace(
  lang: ModelScriptEditorLanguageOption,
): ResolvedLanguageStarterWorkspace {
  const starter = HERO_EXAMPLES.find((ex) => ex.lang === lang.id);
  const langInfo = EDITOR_LANGUAGE_MAP.get(lang.id.toLowerCase());

  const rawFiles = starter?.files
    ? { ...starter.files }
    : langInfo?.defaultFiles
      ? { ...langInfo.defaultFiles }
      : undefined;

  const rawActiveFile =
    starter?.activeFile ?? langInfo?.defaultActiveFile ?? (rawFiles ? Object.keys(rawFiles)[0] : undefined);

  const code =
    (rawFiles && rawActiveFile ? rawFiles[rawActiveFile] : undefined) || starter?.code || langInfo?.defaultCode || "";

  const title = starter?.title || lang.label;

  const hasRawFiles = rawFiles !== undefined && Object.keys(rawFiles).length > 0;
  let primaryFile: string;
  if (hasRawFiles) {
    primaryFile = rawActiveFile || Object.keys(rawFiles)[0]!;
  } else {
    const normalizedExt = lang.ext.startsWith(".") ? lang.ext : `.${lang.ext}`;
    const moClassMatch =
      normalizedExt === ".mo" ? code.match(/(?:model|class|block|connector|package)\s+([A-Za-z0-9_]+)/) : null;
    primaryFile = moClassMatch?.[1] ? `${moClassMatch[1]}.mo` : buildStarterFilename(title, lang.ext);
  }
  const files: Record<string, string> = hasRawFiles ? rawFiles : { [primaryFile]: code };

  return {
    title,
    code,
    files,
    primaryFile,
    dialect: lang.id,
  };
}

/**
 * Synchronously launches a standalone VS Code Web workspace prepopulated with the language's starter files.
 */
export function launchLanguageInVsCode(lang: ModelScriptEditorLanguageOption): void {
  const ws = resolveLanguageStarterWorkspace(lang);
  openArtifactInVsCodeWindow({
    artifactId: `artifact-studio-${lang.id}`,
    title: ws.title,
    dialect: ws.dialect,
    code: ws.code,
    viewConfig: {
      title: ws.title,
      code: ws.code,
      dialect: ws.dialect,
      files: ws.files,
      primaryFile: ws.primaryFile,
    },
  });
}

/**
 * Sorts Studio language tiles by maturity tier (Beta -> Alpha -> Pre-Alpha), pinned order, and label.
 */
export function sortStudioLanguages(
  langs: readonly ModelScriptEditorLanguageOption[],
): ModelScriptEditorLanguageOption[] {
  return [...langs].sort((a, b) => {
    const tierDiff = TIER_PRIORITY[getLanguageMaturityTier(a.id)] - TIER_PRIORITY[getLanguageMaturityTier(b.id)];
    if (tierDiff !== 0) return tierDiff;

    const pinA = PINNED_INDEX_MAP.get(a.id);
    const pinB = PINNED_INDEX_MAP.get(b.id);
    if (pinA !== undefined && pinB !== undefined) return pinA - pinB;
    if (pinA !== undefined) return -1;
    if (pinB !== undefined) return 1;

    return a.label.localeCompare(b.label);
  });
}

/**
 * Resolves the `/file-icons/*` asset URL for a language tile.
 */
export function getLanguageTileIconUrl(lang: ModelScriptEditorLanguageOption): string {
  return getFileIconPath(`Main${lang.ext}`, lang.id);
}
