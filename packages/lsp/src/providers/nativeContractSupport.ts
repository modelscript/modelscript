// SPDX-License-Identifier: AGPL-3.0-or-later
// Native ModelScript (`/native`) contract inference inlay hints & "Pin inferred contract" quick fixes.
// Consumes JSON emitted by `msc check <file> --emit-contracts-json` with per-document-version caching.

import {
  CodeAction,
  CodeActionKind,
  type Hover,
  InlayHint,
  InlayHintKind,
  MarkupKind,
  Position,
  Range,
  TextEdit,
} from "vscode-languageserver";

export interface NativeContractSummary {
  name: string;
  file: string;
  line: number; // 1-based line number emitted by `msc`
  kind: "function" | "entity";
  requires: string[];
  ensures: string[];
  modifies: string[];
  inferredRequires: string[];
  inferredEnsures: string[];
  pureFrame: boolean;
}

interface CacheEntry {
  version: number;
  summaries: NativeContractSummary[];
}

const MAX_CACHE_ENTRIES = 64;
const contractCache = new Map<string, CacheEntry>();

export function clearNativeContractCache(): void {
  contractCache.clear();
}

export function isNativeModelScriptUri(uri: string): boolean {
  const lower = uri.toLowerCase();
  return lower.endsWith(".ms") || lower.endsWith(".msx");
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function parseContractsJson(raw: string): NativeContractSummary[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    const out: NativeContractSummary[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const name = typeof obj["name"] === "string" ? obj["name"] : "";
      const file = typeof obj["file"] === "string" ? obj["file"] : "";
      const lineRaw = obj["line"];
      const line = typeof lineRaw === "number" && Number.isFinite(lineRaw) ? lineRaw : 0;
      if (!name || line <= 0) continue;
      out.push({
        name,
        file,
        line,
        kind: obj["kind"] === "entity" ? "entity" : "function",
        requires: toStringArray(obj["requires"]),
        ensures: toStringArray(obj["ensures"]),
        modifies: toStringArray(obj["modifies"]),
        inferredRequires: toStringArray(obj["inferredRequires"]),
        inferredEnsures: toStringArray(obj["inferredEnsures"]),
        pureFrame: Boolean(obj["pureFrame"]),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function filterSummariesForFile(summaries: NativeContractSummary[], filePath: string): NativeContractSummary[] {
  const target = normalizePath(filePath);
  return summaries.filter((s) => {
    const sf = normalizePath(s.file);
    if (!sf) return false;
    return sf === target || target.endsWith("/" + sf) || sf.endsWith("/" + target);
  });
}

function getUnpinnedContracts(summary: NativeContractSummary): {
  unpinnedRequires: string[];
  unpinnedEnsures: string[];
} {
  const reqSet = new Set(summary.requires.map((s) => s.trim()));
  const ensSet = new Set(summary.ensures.map((s) => s.trim()));
  return {
    unpinnedRequires: summary.inferredRequires.filter((r) => !reqSet.has(r.trim())),
    unpinnedEnsures: summary.inferredEnsures.filter((e) => !ensSet.has(e.trim())),
  };
}

function formatContractTooltip(summary: NativeContractSummary): string {
  const lines: string[] = [`**${summary.kind} \`${summary.name}\`**`];
  if (summary.requires.length > 0) {
    lines.push(`- require: \`${summary.requires.join("; ")}\``);
  }
  if (summary.ensures.length > 0) {
    lines.push(`- ensure: \`${summary.ensures.join("; ")}\``);
  }
  const { unpinnedRequires, unpinnedEnsures } = getUnpinnedContracts(summary);
  if (unpinnedRequires.length > 0) {
    lines.push(`- inferred require: \`${unpinnedRequires.join("; ")}\``);
  }
  if (unpinnedEnsures.length > 0) {
    lines.push(`- inferred ensure: \`${unpinnedEnsures.join("; ")}\``);
  }
  if (summary.modifies.length > 0) {
    lines.push(`- modifies: \`${summary.modifies.join(", ")}\``);
  } else if (summary.pureFrame && summary.kind === "function") {
    lines.push(`- frame: \`pure\``);
  }
  return lines.join("\n");
}

export function buildNativeContractInlayHints(
  text: string,
  summaries: NativeContractSummary[],
  range?: Range,
): InlayHint[] {
  const lines = text.split(/\r?\n/);
  const hints: InlayHint[] = [];

  for (const summary of summaries) {
    const lineIdx = summary.line - 1;
    if (lineIdx < 0 || lineIdx >= lines.length) continue;
    if (range && (lineIdx < range.start.line || lineIdx > range.end.line)) continue;

    const { unpinnedRequires, unpinnedEnsures } = getUnpinnedContracts(summary);
    const parts: string[] = [];
    for (const r of unpinnedRequires) parts.push(`require ${r}`);
    for (const e of unpinnedEnsures) parts.push(`ensure ${e}`);
    if (summary.modifies.length > 0) {
      parts.push(`modifies(${summary.modifies.join(", ")})`);
    } else if (summary.pureFrame && summary.kind === "function" && parts.length > 0) {
      parts.push("pure");
    }

    if (parts.length === 0) continue;

    const lineText = lines[lineIdx] ?? "";
    hints.push({
      position: Position.create(lineIdx, lineText.length),
      label: `  // inferred: ${parts.join("; ")}`,
      kind: InlayHintKind.Type,
      paddingLeft: true,
      tooltip: {
        kind: MarkupKind.Markdown,
        value: formatContractTooltip(summary),
      },
    });
  }

  return hints;
}

function formatContractBlock(keyword: "require" | "ensure", items: string[], indent: string): string {
  if (items.length === 1) {
    return `${indent}${keyword} ${items[0]};\n`;
  }
  const inner = items.map((item) => `${indent}  ${item};\n`).join("");
  return `${indent}${keyword} {\n${inner}${indent}}\n`;
}

function findBodyOpenBraceLine(lines: string[], startLine: number): { braceLine: number; bodyIndent: string } | null {
  const maxScan = Math.min(lines.length - 1, startLine + 6);
  for (let i = Math.max(0, startLine); i <= maxScan; i += 1) {
    const line = lines[i] ?? "";
    const braceIdx = line.indexOf("{");
    if (braceIdx !== -1) {
      const declIndentMatch = (lines[startLine] ?? line).match(/^(\s*)/);
      const declIndent = declIndentMatch ? declIndentMatch[1] : "";
      return { braceLine: i, bodyIndent: `${declIndent}  ` };
    }
  }
  return null;
}

export function buildPinContractCodeActions(
  uri: string,
  text: string,
  summaries: NativeContractSummary[],
  range?: Range,
): CodeAction[] {
  const lines = text.split(/\r?\n/);
  const actions: CodeAction[] = [];

  for (const summary of summaries) {
    const lineIdx = summary.line - 1;
    if (lineIdx < 0 || lineIdx >= lines.length) continue;
    if (range && (lineIdx < range.start.line - 1 || lineIdx > range.end.line + 1)) continue;

    const { unpinnedRequires, unpinnedEnsures } = getUnpinnedContracts(summary);
    if (unpinnedRequires.length === 0 && unpinnedEnsures.length === 0) continue;

    const bodyLoc = findBodyOpenBraceLine(lines, lineIdx);
    if (!bodyLoc) continue;

    let insertText = "";
    if (unpinnedRequires.length > 0) {
      insertText += formatContractBlock("require", unpinnedRequires, bodyLoc.bodyIndent);
    }
    if (unpinnedEnsures.length > 0) {
      insertText += formatContractBlock("ensure", unpinnedEnsures, bodyLoc.bodyIndent);
    }

    const insertPos = Position.create(bodyLoc.braceLine + 1, 0);
    const edit: TextEdit = TextEdit.insert(insertPos, insertText);
    actions.push({
      title: `Pin inferred contract for '${summary.name}'`,
      kind: CodeActionKind.QuickFix,
      edit: {
        changes: {
          [uri]: [edit],
        },
      },
    });
  }

  return actions;
}

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

async function resolveMscBinary(
  startDir: string,
  fsMod: { existsSync: (p: string) => boolean },
  pathMod: { join: (...parts: string[]) => string; dirname: (p: string) => string },
): Promise<string | null> {
  const envBin = process.env["MSCRIPT_NATIVE_MSC"];
  if (envBin && fsMod.existsSync(envBin)) return envBin;

  let dir = startDir;
  for (let i = 0; i < 10; i += 1) {
    const candidate = pathMod.join(dir, "native", "packages", "compiler", "bin", "msc");
    if (fsMod.existsSync(candidate)) return candidate;
    const direct = pathMod.join(dir, "packages", "compiler", "bin", "msc");
    if (fsMod.existsSync(direct)) return direct;
    const parent = pathMod.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function runMscContractsJson(uri: string, text: string): Promise<NativeContractSummary[]> {
  if (!isNodeRuntime() || !uri.startsWith("file://")) return [];

  // Use indirect module specifiers so browser bundlers do not attempt to bundle Node builtins.
  const urlSpec = "node:url";
  const pathSpec = "node:path";
  const fsSpec = "node:fs";
  const cpSpec = "node:child_process";

  const urlMod = (await import(urlSpec)) as { fileURLToPath: (u: string) => string };
  const pathMod = (await import(pathSpec)) as {
    join: (...parts: string[]) => string;
    dirname: (p: string) => string;
  };
  const fsMod = (await import(fsSpec)) as {
    existsSync: (p: string) => boolean;
    readFileSync: (p: string, enc: string) => string;
  };
  const cpMod = (await import(cpSpec)) as {
    execFile: (
      file: string,
      args: string[],
      opts: { cwd?: string; timeout?: number; maxBuffer?: number },
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => void;
  };

  let filePath: string;
  try {
    filePath = urlMod.fileURLToPath(uri);
  } catch {
    return [];
  }
  if (!fsMod.existsSync(filePath)) return [];
  try {
    const diskText = fsMod.readFileSync(filePath, "utf8");
    if (diskText !== text) {
      // Avoid reporting stale line numbers when the editor buffer differs from disk.
      return [];
    }
  } catch {
    return [];
  }

  const mscBin = await resolveMscBinary(pathMod.dirname(filePath), fsMod, pathMod);
  if (!mscBin) return [];

  const nativeRoot = pathMod.dirname(pathMod.dirname(pathMod.dirname(pathMod.dirname(mscBin))));
  const stdout = await new Promise<string>((resolve) => {
    cpMod.execFile(
      mscBin,
      ["check", filePath, "--emit-contracts-json"],
      { cwd: nativeRoot, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (_err, out) => {
        resolve(typeof out === "string" ? out : "");
      },
    );
  });

  const parsed = parseContractsJson(stdout);
  return filterSummariesForFile(parsed, filePath);
}

export async function getCachedNativeContracts(
  uri: string,
  version: number,
  text: string,
): Promise<NativeContractSummary[]> {
  const existing = contractCache.get(uri);
  if (existing && existing.version === version) {
    return existing.summaries;
  }
  const summaries = await runMscContractsJson(uri, text);
  if (contractCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = contractCache.keys().next().value;
    if (oldestKey !== undefined) contractCache.delete(oldestKey);
  }
  contractCache.set(uri, { version, summaries });
  return summaries;
}

export async function getNativeContractInlayHints(
  uri: string,
  version: number,
  text: string,
  range?: Range,
): Promise<InlayHint[]> {
  if (!isNativeModelScriptUri(uri)) return [];
  const summaries = await getCachedNativeContracts(uri, version, text);
  return buildNativeContractInlayHints(text, summaries, range);
}

export async function getNativeContractCodeActions(
  uri: string,
  version: number,
  text: string,
  range?: Range,
): Promise<CodeAction[]> {
  if (!isNativeModelScriptUri(uri)) return [];
  const summaries = await getCachedNativeContracts(uri, version, text);
  return buildPinContractCodeActions(uri, text, summaries, range);
}

export function buildNativeContractHover(
  summaries: NativeContractSummary[],
  line: number,
  word?: string,
): Hover | null {
  let match = summaries.find((s) => s.line === line + 1);
  if (!match && word) {
    match = summaries.find((s) => s.name === word || s.name.endsWith(`_${word}`));
  }
  if (!match) return null;

  const sections: string[] = [];
  const explicitLines: string[] = [];
  for (const r of match.requires) explicitLines.push(`require ${r};`);
  for (const e of match.ensures) explicitLines.push(`ensure ${e};`);
  if (explicitLines.length > 0) {
    sections.push(`**Contracts**\n\`\`\`modelscript\n${explicitLines.join("\n")}\n\`\`\``);
  }

  const inferredLines: string[] = [];
  for (const r of match.inferredRequires) {
    if (!match.requires.includes(r)) inferredLines.push(`require ${r};`);
  }
  for (const e of match.inferredEnsures) {
    if (!match.ensures.includes(e)) inferredLines.push(`ensure ${e};`);
  }
  if (inferredLines.length > 0) {
    sections.push(`**Inferred Contracts**\n\`\`\`modelscript\n${inferredLines.join("\n")}\n\`\`\``);
  }

  if (match.kind !== "entity") {
    if (match.pureFrame && match.modifies.length === 0) {
      sections.push("**Frame**\n`pure`");
    } else if (match.modifies.length > 0) {
      sections.push(`**Frame**\n\`modifies(${match.modifies.join(", ")})\``);
    }
  }

  if (sections.length === 0) return null;

  const header = `**${match.kind} \`${match.name}\`**`;
  return {
    contents: {
      kind: MarkupKind.Markdown,
      value: [header, ...sections].join("\n\n"),
    },
  };
}

export async function getNativeContractHover(
  uri: string,
  version: number,
  text: string,
  line: number,
  word?: string,
): Promise<Hover | null> {
  if (!isNativeModelScriptUri(uri)) return null;
  const summaries = await getCachedNativeContracts(uri, version, text);
  return buildNativeContractHover(summaries, line, word);
}
