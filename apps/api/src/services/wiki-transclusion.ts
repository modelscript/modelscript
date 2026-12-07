// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import YAML from "yaml";
import type { LibraryDatabase } from "../database.js";
import type {
  CorpusLockEntry,
  CorpusSplit,
  ResolvedTransclusionBlock,
  TransclusionDirective,
  TransclusionStatus,
  TransclusionTargetKind,
  WikiArticleRecord,
  WikiTier,
} from "./encyclopedia-types.js";

const VALID_EXPLICIT_KINDS = new Set<TransclusionTargetKind>(["wiki", "pkg", "sft", "rlvr", "cite"]);
const VALID_SPLITS = new Set<CorpusSplit>(["pretrain", "sft", "rlvr-train", "rlvr-eval-heldout"]);
const VALID_TIERS = new Set<WikiTier>(["virtual", "draft", "compiled", "peer_reviewed", "gold"]);
const MAX_TRANSCLUSION_DEPTH = 3;

export interface ResolveTransclusionsOptions {
  mode?: "living" | "pinned" | undefined;
  seenBlockHashes?: Set<string> | undefined;
  stack?: string[] | undefined;
  hostSplit?: CorpusSplit | undefined;
}

export interface ResolveTransclusionsResult {
  resolvedMd: string;
  blocks: ResolvedTransclusionBlock[];
  lockEntries: CorpusLockEntry[];
  brokenCount: number;
}

export interface IndexWikiArticleInput {
  slug: string;
  spaceId?: string | null | undefined;
  spaceNamespace?: string | null | undefined;
  spaceSlug?: string | null | undefined;
  filePath?: string | undefined;
  commitSha?: string | undefined;
  title?: string | undefined;
  summary?: string | null | undefined;
  domain?: string | undefined;
  bodyMd: string;
  split?: CorpusSplit | undefined;
  tier?: WikiTier | undefined;
  license?: string | undefined;
  citations?: string[] | undefined;
  isAiAssisted?: boolean | undefined;
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/).filter(Boolean);
  return Math.max(words.length, Math.ceil(words.length * 1.3));
}

export function computeDensityScore(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const tokens = trimmed.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  if (tokens.length === 0) return 0;
  const uniqueRatio = new Set(tokens).size / tokens.length;
  const hasCode = /```[\s\S]*?```/.test(trimmed) ? 0.1 : 0;
  const hasStructure = /^#{1,6}\s+/m.test(trimmed) ? 0.08 : 0;
  const hasMathOrEq = /(\$\$[\s\S]*?\$\$|\bconnect\s*\(|\bequation\b)/i.test(trimmed) ? 0.07 : 0;
  const lengthFactor = Math.min(1, tokens.length / 40);
  const raw = uniqueRatio * 0.75 * lengthFactor + hasCode + hasStructure + hasMathOrEq;
  return Number(Math.max(0, Math.min(1, raw)).toFixed(4));
}

/**
 * Strip optional leading YAML frontmatter (`--- ... ---`) and return parsed metadata + clean markdown body.
 */
export function parseYamlFrontmatter(rawMd: string): {
  frontmatter: Record<string, unknown>;
  bodyMd: string;
} {
  const match = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, bodyMd: rawMd };
  }
  const yamlBlock = match[1] ?? "";
  const restBody = match[2] ?? "";
  try {
    const parsed = YAML.parse(yamlBlock);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        frontmatter: parsed as Record<string, unknown>,
        bodyMd: restBody,
      };
    }
  } catch {
    // Ignore malformed YAML frontmatter and treat full text as body
  }
  return { frontmatter: {}, bodyMd: rawMd };
}

/**
 * Slugifies a Markdown heading into a canonical anchor id (GitHub-style).
 */
export function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .replace(/\s+#+\s*$/, "")
    .toLowerCase()
    .replace(/[`*_~()[\]{}'":.,!?/\\+=<>@#$%^&|;]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Extracts a heading section matching `anchor` from Markdown, respecting fenced code blocks.
 */
export function extractMarkdownSection(md: string, anchor: string): string | null {
  const normalizedAnchor = slugifyHeading(anchor.replace(/^#/, ""));
  if (!normalizedAnchor) return null;

  const lines = md.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  let capturing = false;
  let capturedLevel = 0;
  const outLines: string[] = [];

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (ch === fenceChar && marker.length >= fenceLen && (fenceMatch[2] ?? "").trim() === "") {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      if (capturing) {
        outLines.push(line);
      }
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = (headingMatch[1] ?? "#").length;
        const rawHeading = headingMatch[2] ?? "";
        const customIdMatch = rawHeading.match(/\{#([a-zA-Z0-9_-]+)\}\s*$/);
        const headingTextWithoutId = customIdMatch ? rawHeading.slice(0, customIdMatch.index).trim() : rawHeading;
        const computedSlug = slugifyHeading(headingTextWithoutId);
        const customSlug = customIdMatch?.[1] ? slugifyHeading(customIdMatch[1]) : "";

        if (capturing) {
          if (level <= capturedLevel) {
            break;
          }
          outLines.push(line);
          continue;
        }

        if (computedSlug === normalizedAnchor || (customSlug && customSlug === normalizedAnchor)) {
          capturing = true;
          capturedLevel = level;
          outLines.push(line);
          continue;
        }
      }
    }

    if (capturing) {
      outLines.push(line);
    }
  }

  if (!capturing) {
    return null;
  }

  return outLines.join("\n").trim();
}

function parseKeyValuePairs(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tokenRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,;]+))|([a-zA-Z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(raw)) !== null) {
    if (m[1]) {
      const val = m[2] ?? m[3] ?? m[4] ?? "";
      result[m[1]] = val;
    } else if (m[5]) {
      result[m[5]] = "true";
    }
  }
  return result;
}

function splitTargetRefAnchorVersion(rest: string): {
  ref: string;
  anchor: string | null;
  pinnedVersion: string | null;
} {
  const trimmed = rest.trim();
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const beforeHash = trimmed.slice(0, hashIdx);
    const afterHash = trimmed.slice(hashIdx + 1);
    const atInAfter = afterHash.indexOf("@");
    let anchor = afterHash;
    let pinnedVersion: string | null = null;
    let ref = beforeHash;

    if (atInAfter >= 0) {
      anchor = afterHash.slice(0, atInAfter);
      pinnedVersion = afterHash.slice(atInAfter + 1).trim() || null;
    } else {
      const lastAtBefore = beforeHash.lastIndexOf("@");
      if (lastAtBefore > 0 && !beforeHash.slice(lastAtBefore + 1).includes("/")) {
        ref = beforeHash.slice(0, lastAtBefore);
        pinnedVersion = beforeHash.slice(lastAtBefore + 1).trim() || null;
      }
    }

    return {
      ref: ref.trim(),
      anchor: anchor.trim() || null,
      pinnedVersion,
    };
  }

  const lastAt = trimmed.lastIndexOf("@");
  if (lastAt > 0 && !trimmed.slice(lastAt + 1).includes("/")) {
    return {
      ref: trimmed.slice(0, lastAt).trim(),
      anchor: null,
      pinnedVersion: trimmed.slice(lastAt + 1).trim() || null,
    };
  }

  return {
    ref: trimmed,
    anchor: null,
    pinnedVersion: null,
  };
}

function parseSingleDirective(rawFull: string, inner: string): TransclusionDirective | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;

  const firstColon = trimmed.indexOf(":");
  if (firstColon <= 0) return null;

  const rawKind = trimmed.slice(0, firstColon).trim().toLowerCase();
  const afterColon = trimmed.slice(firstColon + 1).trim();

  if (rawKind === "query") {
    const spaceIdx = afterColon.search(/\s/);
    const targetTypes = (spaceIdx >= 0 ? afterColon.slice(0, spaceIdx) : afterColon).trim();
    const attrStr = spaceIdx >= 0 ? afterColon.slice(spaceIdx + 1).trim() : "";
    const queryParams = parseKeyValuePairs(attrStr);
    return {
      raw: rawFull,
      kind: "query",
      ref: targetTypes || "qa",
      anchor: null,
      pinnedVersion: null,
      options: {},
      queryParams,
    };
  }

  if (!VALID_EXPLICIT_KINDS.has(rawKind as TransclusionTargetKind)) {
    return null;
  }

  const pipeIdx = afterColon.indexOf("|");
  const mainPart = (pipeIdx >= 0 ? afterColon.slice(0, pipeIdx) : afterColon).trim();
  const optsPart = pipeIdx >= 0 ? afterColon.slice(pipeIdx + 1).trim() : "";

  const { ref, anchor, pinnedVersion } = splitTargetRefAnchorVersion(mainPart);
  if (!ref) return null;

  return {
    raw: rawFull,
    kind: rawKind as TransclusionTargetKind,
    ref,
    anchor,
    pinnedVersion,
    options: optsPart ? parseKeyValuePairs(optsPart) : {},
  };
}

/**
 * Extracts explicit `![[kind:ref#anchor@version | opts]]` and graph `![[query:...]]`
 * directives outside fenced code blocks.
 */
export function parseTransclusionDirectives(bodyMd: string): TransclusionDirective[] {
  const directives: TransclusionDirective[] = [];
  const lines = bodyMd.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (ch === fenceChar && marker.length >= fenceLen && (fenceMatch[2] ?? "").trim() === "") {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (inFence) continue;

    const regex = /!\[\[([^\]]+)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(line)) !== null) {
      const parsed = parseSingleDirective(m[0], m[1] ?? "");
      if (parsed) {
        directives.push(parsed);
      }
    }
  }

  return directives;
}

function isSplitViolation(hostSplit: CorpusSplit, targetSplit: CorpusSplit): boolean {
  return hostSplit !== "rlvr-eval-heldout" && targetSplit === "rlvr-eval-heldout";
}

function mapWikiRow(row: Record<string, unknown>): WikiArticleRecord {
  let citations: string[] = [];
  try {
    const parsed = JSON.parse(String(row["citations_json"] ?? "[]"));
    if (Array.isArray(parsed)) {
      citations = parsed.map((c) => String(c));
    }
  } catch {
    citations = [];
  }
  const splitRaw = String(row["split"] ?? "pretrain") as CorpusSplit;
  const tierRaw = String(row["tier"] ?? "draft") as WikiTier;

  return {
    slug: String(row["slug"]),
    spaceId: row["space_id"] !== null && row["space_id"] !== undefined ? String(row["space_id"]) : null,
    spaceNamespace:
      row["space_namespace"] !== null && row["space_namespace"] !== undefined ? String(row["space_namespace"]) : null,
    spaceSlug: row["space_slug"] !== null && row["space_slug"] !== undefined ? String(row["space_slug"]) : null,
    filePath: String(row["file_path"] ?? ""),
    commitSha: String(row["commit_sha"] ?? ""),
    title: String(row["title"] ?? ""),
    summary: row["summary"] !== null && row["summary"] !== undefined ? String(row["summary"]) : null,
    domain: String(row["domain"] ?? "general"),
    bodyMd: String(row["body_md"] ?? ""),
    split: VALID_SPLITS.has(splitRaw) ? splitRaw : "pretrain",
    tier: VALID_TIERS.has(tierRaw) ? tierRaw : "draft",
    license: String(row["license"] ?? "CC-BY-SA-4.0"),
    tokenCount: Number(row["token_count"] ?? 0),
    densityScore: Number(row["density_score"] ?? 0),
    contentSha256: String(row["content_sha256"] ?? ""),
    citations,
    isAiAssisted: Boolean(Number(row["is_ai_assisted"] ?? 0)),
    updatedAt: String(row["updated_at"] ?? ""),
  };
}

export function getWikiArticleBySlug(database: LibraryDatabase, slug: string): WikiArticleRecord | null {
  const row = database.db.prepare(`SELECT * FROM wiki_articles WHERE slug = ?`).get(slug) as
    Record<string, unknown> | undefined;
  return row ? mapWikiRow(row) : null;
}

function makeBrokenBlock(
  directive: TransclusionDirective,
  status: TransclusionStatus,
  errorMessage: string,
  extra?: Partial<ResolvedTransclusionBlock>,
): ResolvedTransclusionBlock {
  return {
    directive,
    status,
    sourceSpace: extra?.sourceSpace ?? null,
    sourcePath: extra?.sourcePath ?? null,
    commitSha: extra?.commitSha ?? null,
    blockSha256: extra?.blockSha256 ?? null,
    resolvedSplit: extra?.resolvedSplit ?? null,
    resolvedLicense: extra?.resolvedLicense ?? null,
    renderedMd: `<!-- transclusion ${status}: ${errorMessage} -->`,
    errorMessage,
  };
}

function dedupOrEmit(
  directive: TransclusionDirective,
  content: string,
  meta: {
    sourceSpace: string | null;
    sourcePath: string | null;
    commitSha: string;
    resolvedSplit: CorpusSplit;
    resolvedLicense: string;
    label: string;
  },
  seenBlockHashes: Set<string>,
  lockEntries: CorpusLockEntry[],
): ResolvedTransclusionBlock {
  const blockSha256 = sha256Hex(content);
  lockEntries.push({
    ref: directive.ref,
    kind: directive.kind,
    anchor: directive.anchor,
    version: directive.pinnedVersion,
    commitSha: meta.commitSha,
    blockSha256,
    license: meta.resolvedLicense,
    split: meta.resolvedSplit,
  });

  if (seenBlockHashes.has(blockSha256)) {
    const anchorPart = directive.anchor ? `#${directive.anchor}` : "";
    const shortHash = blockSha256.slice(0, 12);
    return {
      directive,
      status: "ok",
      sourceSpace: meta.sourceSpace,
      sourcePath: meta.sourcePath,
      commitSha: meta.commitSha,
      blockSha256,
      resolvedSplit: meta.resolvedSplit,
      resolvedLicense: meta.resolvedLicense,
      deduplicated: true,
      renderedMd: `> [Cross-reference: ${meta.label} (${directive.kind}:${directive.ref}${anchorPart}) — canonical block \`${shortHash}\` already included]`,
    };
  }

  seenBlockHashes.add(blockSha256);
  return {
    directive,
    status: "ok",
    sourceSpace: meta.sourceSpace,
    sourcePath: meta.sourcePath,
    commitSha: meta.commitSha,
    blockSha256,
    resolvedSplit: meta.resolvedSplit,
    resolvedLicense: meta.resolvedLicense,
    renderedMd: content,
  };
}

function resolveDirective(
  database: LibraryDatabase,
  directive: TransclusionDirective,
  hostSplit: CorpusSplit,
  mode: "living" | "pinned",
  seenBlockHashes: Set<string>,
  stack: string[],
  lockEntries: CorpusLockEntry[],
): { block: ResolvedTransclusionBlock; nestedBrokenCount: number } {
  if (directive.kind === "wiki") {
    const targetSlug = directive.ref.replace(/^wiki:/i, "").trim();
    if (stack.includes(targetSlug)) {
      return {
        block: makeBrokenBlock(
          directive,
          "cycle_error",
          `Transclusion cycle detected: ${[...stack, targetSlug].join(" -> ")}`,
        ),
        nestedBrokenCount: 0,
      };
    }
    if (stack.length >= MAX_TRANSCLUSION_DEPTH) {
      return {
        block: makeBrokenBlock(
          directive,
          "cycle_error",
          `Max transclusion depth (${MAX_TRANSCLUSION_DEPTH}) exceeded for '${targetSlug}'`,
        ),
        nestedBrokenCount: 0,
      };
    }

    const target = getWikiArticleBySlug(database, targetSlug);
    if (!target) {
      return {
        block: makeBrokenBlock(directive, "missing_target", `Target wiki article '${targetSlug}' not found`),
        nestedBrokenCount: 0,
      };
    }

    const sourceSpace =
      target.spaceNamespace && target.spaceSlug ? `@${target.spaceNamespace}/${target.spaceSlug}` : target.spaceId;

    if (isSplitViolation(hostSplit, target.split)) {
      return {
        block: makeBrokenBlock(
          directive,
          "split_violation",
          `Split firewall blocked '${hostSplit}' host from transcluding '${target.split}' target '${target.slug}'`,
          {
            sourceSpace,
            sourcePath: target.filePath,
            commitSha: target.commitSha,
            resolvedSplit: target.split,
            resolvedLicense: target.license,
          },
        ),
        nestedBrokenCount: 0,
      };
    }

    const effectiveSplit: CorpusSplit = hostSplit === "rlvr-eval-heldout" ? target.split : hostSplit;

    const nested = resolveMarkdownTransclusions(database, target.bodyMd, {
      mode,
      seenBlockHashes,
      stack: [...stack, target.slug],
      hostSplit: effectiveSplit,
    });

    for (const nestedLock of nested.lockEntries) {
      lockEntries.push(nestedLock);
    }

    const nestedCycle = nested.blocks.find((b) => b.status === "cycle_error");
    if (nestedCycle) {
      return {
        block: makeBrokenBlock(
          directive,
          "cycle_error",
          nestedCycle.errorMessage ?? `Transclusion cycle detected inside '${target.slug}'`,
          {
            sourceSpace,
            sourcePath: target.filePath,
            commitSha: target.commitSha,
            resolvedSplit: target.split,
            resolvedLicense: target.license,
          },
        ),
        nestedBrokenCount: Math.max(0, nested.brokenCount - 1),
      };
    }

    const nestedSplitViolation = nested.blocks.find((b) => b.status === "split_violation");
    if (nestedSplitViolation) {
      return {
        block: makeBrokenBlock(
          directive,
          "split_violation",
          nestedSplitViolation.errorMessage ?? `Transitive split firewall violation inside '${target.slug}'`,
          {
            sourceSpace,
            sourcePath: target.filePath,
            commitSha: target.commitSha,
            resolvedSplit: target.split,
            resolvedLicense: target.license,
          },
        ),
        nestedBrokenCount: Math.max(0, nested.brokenCount - 1),
      };
    }

    let contentToEmbed = nested.resolvedMd;
    if (directive.anchor) {
      const section = extractMarkdownSection(nested.resolvedMd, directive.anchor);
      if (section === null) {
        return {
          block: makeBrokenBlock(
            directive,
            "broken_anchor",
            `Anchor '#${directive.anchor}' not found in '${target.slug}'`,
            {
              sourceSpace,
              sourcePath: target.filePath,
              commitSha: target.commitSha,
              resolvedSplit: target.split,
              resolvedLicense: target.license,
            },
          ),
          nestedBrokenCount: nested.brokenCount,
        };
      }
      contentToEmbed = section;
    }

    const block = dedupOrEmit(
      directive,
      contentToEmbed,
      {
        sourceSpace,
        sourcePath: target.filePath,
        commitSha: target.commitSha,
        resolvedSplit: target.split,
        resolvedLicense: target.license,
        label: target.title,
      },
      seenBlockHashes,
      lockEntries,
    );
    return { block, nestedBrokenCount: nested.brokenCount };
  }

  if (directive.kind === "pkg") {
    const pkgRow = database.db
      .prepare(`SELECT id, name, description, readme, readme_filename, license, space_id FROM packages WHERE name = ?`)
      .get(directive.ref) as Record<string, unknown> | undefined;

    if (!pkgRow) {
      return {
        block: makeBrokenBlock(directive, "missing_target", `Package '${directive.ref}' not found`),
        nestedBrokenCount: 0,
      };
    }

    const pkgId = Number(pkgRow["id"]);
    const verRow = (
      directive.pinnedVersion
        ? database.db
            .prepare(
              `SELECT version, tarball_shasum, manifest FROM package_versions WHERE package_id = ? AND version = ?`,
            )
            .get(pkgId, directive.pinnedVersion)
        : database.db
            .prepare(
              `SELECT version, tarball_shasum, manifest FROM package_versions WHERE package_id = ? ORDER BY published_at DESC LIMIT 1`,
            )
            .get(pkgId)
    ) as Record<string, unknown> | undefined;

    const spaceId = pkgRow["space_id"] ? String(pkgRow["space_id"]) : null;
    const space = spaceId ? database.getSpaceById(spaceId) : null;
    const sourceSpace = space ? `@${space.owner_namespace}/${space.slug}` : spaceId;
    const pkgName = String(pkgRow["name"]);
    const pkgReadme = pkgRow["readme"] ? String(pkgRow["readme"]) : "";
    const pkgDesc = pkgRow["description"] ? String(pkgRow["description"]) : "";
    const rawContent = pkgReadme || `# ${pkgName}\n\n${pkgDesc || "ModelScript package."}`;

    let contentToEmbed = rawContent;
    if (directive.anchor) {
      const section = extractMarkdownSection(rawContent, directive.anchor);
      if (section === null) {
        return {
          block: makeBrokenBlock(
            directive,
            "broken_anchor",
            `Anchor '#${directive.anchor}' not found in package '${pkgName}'`,
            { sourceSpace, sourcePath: String(pkgRow["readme_filename"] ?? "README.md") },
          ),
          nestedBrokenCount: 0,
        };
      }
      contentToEmbed = section;
    }

    const license = pkgRow["license"] ? String(pkgRow["license"]) : "AGPL-3.0-or-later";
    const commitSha = verRow?.["tarball_shasum"]
      ? String(verRow["tarball_shasum"])
      : sha256Hex(contentToEmbed).slice(0, 12);

    const block = dedupOrEmit(
      directive,
      contentToEmbed,
      {
        sourceSpace,
        sourcePath: pkgRow["readme_filename"] ? String(pkgRow["readme_filename"]) : "README.md",
        commitSha,
        resolvedSplit: "pretrain",
        resolvedLicense: license,
        label: pkgName,
      },
      seenBlockHashes,
      lockEntries,
    );
    return { block, nestedBrokenCount: 0 };
  }

  if (directive.kind === "sft") {
    const thread = database.db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get(directive.ref) as
      Record<string, unknown> | undefined;

    if (!thread) {
      return {
        block: makeBrokenBlock(directive, "missing_target", `Q&A thread '${directive.ref}' not found`),
        nestedBrokenCount: 0,
      };
    }

    const threadSplitRaw = String(thread["split"] ?? "sft") as CorpusSplit;
    const threadSplit: CorpusSplit = VALID_SPLITS.has(threadSplitRaw) ? threadSplitRaw : "sft";
    if (isSplitViolation(hostSplit, threadSplit)) {
      return {
        block: makeBrokenBlock(
          directive,
          "split_violation",
          `Split firewall blocked '${hostSplit}' host from transcluding '${threadSplit}' Q&A thread '${directive.ref}'`,
          { resolvedSplit: threadSplit },
        ),
        nestedBrokenCount: 0,
      };
    }

    const acceptedId = thread["accepted_answer_id"] ? String(thread["accepted_answer_id"]) : null;
    const answer = (
      acceptedId
        ? database.db.prepare(`SELECT * FROM qa_answers WHERE id = ?`).get(acceptedId)
        : database.db
            .prepare(
              `SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, is_compiler_verified DESC, upvotes DESC LIMIT 1`,
            )
            .get(directive.ref)
    ) as Record<string, unknown> | undefined;

    const branches = database.db
      .prepare(`SELECT * FROM qa_branches WHERE thread_id = ? ORDER BY upvotes DESC LIMIT 5`)
      .all(directive.ref) as Array<Record<string, unknown>>;

    const parts: string[] = [`### Q&A: ${String(thread["title"] ?? directive.ref)}`, String(thread["body_md"] ?? "")];
    if (thread["mre_code"]) {
      const dialect = String(thread["dialect"] ?? "modelica");
      parts.push(`#### Minimal Reproducible Example\n\`\`\`${dialect}\n${String(thread["mre_code"])}\n\`\`\``);
    }
    if (answer) {
      parts.push(`#### Accepted Solution\n${String(answer["body_md"] ?? "")}`);
      if (answer["code_patch"]) {
        const dialect = String(thread["dialect"] ?? "modelica");
        parts.push(`\`\`\`${dialect}\n${String(answer["code_patch"])}\n\`\`\``);
      }
    }
    for (const br of branches) {
      parts.push(
        `#### Branch: ${String(br["branch_title"])} (${String(br["outcome"])})\n${String(br["answer_md"] ?? "")}`,
      );
    }

    const rawContent = parts.join("\n\n");
    let contentToEmbed = rawContent;
    if (directive.anchor) {
      const section = extractMarkdownSection(rawContent, directive.anchor);
      if (section === null) {
        return {
          block: makeBrokenBlock(
            directive,
            "broken_anchor",
            `Anchor '#${directive.anchor}' not found in SFT '${directive.ref}'`,
            {
              resolvedSplit: threadSplit,
            },
          ),
          nestedBrokenCount: 0,
        };
      }
      contentToEmbed = section;
    }

    const commitSha = thread["graduated_commit_sha"]
      ? String(thread["graduated_commit_sha"])
      : sha256Hex(contentToEmbed).slice(0, 12);

    const block = dedupOrEmit(
      directive,
      contentToEmbed,
      {
        sourceSpace: thread["space_id"] ? String(thread["space_id"]) : null,
        sourcePath: `qa/${directive.ref}.md`,
        commitSha,
        resolvedSplit: threadSplit,
        resolvedLicense: "CC-BY-SA-4.0",
        label: String(thread["title"] ?? directive.ref),
      },
      seenBlockHashes,
      lockEntries,
    );
    return { block, nestedBrokenCount: 0 };
  }

  if (directive.kind === "rlvr") {
    const entries = database.db
      .prepare(
        `SELECT * FROM rlvr_leaderboard_entries WHERE env_id = ? OR certificate_id = ? ORDER BY reward DESC, timestamp_ms DESC LIMIT 5`,
      )
      .all(directive.ref, directive.ref) as Array<Record<string, unknown>>;

    const certRow = database.db
      .prepare(
        `SELECT * FROM rlvr_certificates WHERE env_id = ? OR certificate_id = ? ORDER BY timestamp_ms DESC LIMIT 1`,
      )
      .get(directive.ref, directive.ref) as Record<string, unknown> | undefined;

    if (entries.length === 0 && !certRow) {
      return {
        block: makeBrokenBlock(
          directive,
          "missing_target",
          `RLVR environment or certificate '${directive.ref}' not found`,
        ),
        nestedBrokenCount: 0,
      };
    }

    let resolvedSplit: CorpusSplit = "rlvr-train";
    const certJsonRaw = String(entries[0]?.["certificate_json"] ?? certRow?.["certificate_json"] ?? "{}");
    try {
      const parsed = JSON.parse(certJsonRaw) as Record<string, unknown>;
      if (typeof parsed["split"] === "string" && VALID_SPLITS.has(parsed["split"] as CorpusSplit)) {
        resolvedSplit = parsed["split"] as CorpusSplit;
      }
    } catch {
      // ignore
    }

    if (isSplitViolation(hostSplit, resolvedSplit)) {
      return {
        block: makeBrokenBlock(
          directive,
          "split_violation",
          `Split firewall blocked '${hostSplit}' host from transcluding '${resolvedSplit}' RLVR target '${directive.ref}'`,
          { resolvedSplit },
        ),
        nestedBrokenCount: 0,
      };
    }

    const lines = [`### RLVR Benchmark: ${directive.ref}`];
    for (const e of entries) {
      lines.push(
        `- Model \`${String(e["model_id"])}\` | Reward: ${Number(e["reward"]).toFixed(3)} | Hard Pass: ${Boolean(Number(e["hard_pass"]))} | Cert: \`${String(e["certificate_id"])}\``,
      );
    }
    if (entries.length === 0 && certRow) {
      lines.push(
        `- Certificate \`${String(certRow["certificate_id"])}\` | Model \`${String(certRow["model_id"])}\` | Reward: ${Number(certRow["reward"]).toFixed(3)}`,
      );
    }

    const content = lines.join("\n");
    const block = dedupOrEmit(
      directive,
      content,
      {
        sourceSpace: null,
        sourcePath: `rlvr/${directive.ref}`,
        commitSha: String(
          entries[0]?.["certificate_id"] ?? certRow?.["certificate_id"] ?? sha256Hex(content).slice(0, 12),
        ),
        resolvedSplit,
        resolvedLicense: "Apache-2.0",
        label: `RLVR ${directive.ref}`,
      },
      seenBlockHashes,
      lockEntries,
    );
    return { block, nestedBrokenCount: 0 };
  }

  if (directive.kind === "cite") {
    const ref = directive.ref.trim();
    if (!ref || /\s/.test(ref)) {
      return {
        block: makeBrokenBlock(directive, "missing_target", `Invalid or empty citation ref '${directive.ref}'`),
        nestedBrokenCount: 0,
      };
    }
    const content = `> [Citation: \`${ref}\`]`;
    const block = dedupOrEmit(
      directive,
      content,
      {
        sourceSpace: null,
        sourcePath: null,
        commitSha: sha256Hex(ref).slice(0, 12),
        resolvedSplit: "pretrain",
        resolvedLicense: "CC0-1.0",
        label: ref,
      },
      seenBlockHashes,
      lockEntries,
    );
    return { block, nestedBrokenCount: 0 };
  }

  // kind === "query"
  const qParams = directive.queryParams ?? {};
  const kinds = directive.ref
    .split("|")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const limitRaw = Number(qParams["limit"] ?? "5");
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 5;
  const aboutRaw = qParams["about"] ? qParams["about"].replace(/^wiki:/i, "").trim() : undefined;
  const tierFilter = qParams["tier"]?.trim();
  const domainFilter = qParams["domain"]?.trim();

  const lines: string[] = [];

  if (kinds.includes("qa") || kinds.includes("sft")) {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (hostSplit !== "rlvr-eval-heldout") {
      conds.push(`split != 'rlvr-eval-heldout'`);
    }
    if (aboutRaw) {
      conds.push(`(wiki_slug = ? OR domain = ?)`);
      args.push(aboutRaw, aboutRaw.split("/")[0] ?? aboutRaw);
    }
    if (domainFilter) {
      conds.push(`domain = ?`);
      args.push(domainFilter);
    }
    if (tierFilter === "gold") {
      conds.push(`status IN ('verified', 'graduated')`);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = database.db
      .prepare(`SELECT id, title, status, upvotes, split FROM qa_threads ${whereSql} ORDER BY upvotes DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;

    for (const r of rows) {
      lines.push(
        `- [Q&A] **${String(r["title"])}** (\`${String(r["id"])}\`, status=${String(r["status"])}, upvotes=${Number(r["upvotes"])})`,
      );
    }
  }

  if (kinds.includes("rlvr")) {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (aboutRaw) {
      conds.push(`LOWER(env_id) LIKE ?`);
      args.push(`%${aboutRaw.split("/").pop()?.toLowerCase() ?? aboutRaw.toLowerCase()}%`);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = database.db
      .prepare(
        `SELECT env_id, model_id, reward, hard_pass FROM rlvr_leaderboard_entries ${whereSql} ORDER BY reward DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    for (const r of rows) {
      lines.push(
        `- [RLVR] \`${String(r["env_id"])}\` (${String(r["model_id"])}, reward=${Number(r["reward"]).toFixed(3)}, hard_pass=${Boolean(Number(r["hard_pass"]))})`,
      );
    }
  }

  if (kinds.includes("wiki")) {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (hostSplit !== "rlvr-eval-heldout") {
      conds.push(`split != 'rlvr-eval-heldout'`);
    }
    if (domainFilter) {
      conds.push(`domain = ?`);
      args.push(domainFilter);
    }
    if (tierFilter) {
      conds.push(`tier = ?`);
      args.push(tierFilter);
    }
    if (aboutRaw) {
      conds.push(`(slug = ? OR domain = ?)`);
      args.push(aboutRaw, aboutRaw.split("/")[0] ?? aboutRaw);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = database.db
      .prepare(`SELECT slug, title, tier FROM wiki_articles ${whereSql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;

    for (const r of rows) {
      lines.push(`- [Wiki] [${String(r["title"])}](wiki:${String(r["slug"])}) (${String(r["tier"])})`);
    }
  }

  const content = lines.length > 0 ? lines.join("\n") : `_No matching ${directive.ref} items found._`;
  const block = dedupOrEmit(
    directive,
    content,
    {
      sourceSpace: null,
      sourcePath: null,
      commitSha: sha256Hex(content).slice(0, 12),
      resolvedSplit: hostSplit,
      resolvedLicense: "CC-BY-SA-4.0",
      label: `Query(${directive.ref})`,
    },
    seenBlockHashes,
    lockEntries,
  );
  return { block, nestedBrokenCount: 0 };
}

/**
 * Resolves all transclusion directives inside an arbitrary markdown string.
 */
export function resolveMarkdownTransclusions(
  database: LibraryDatabase,
  bodyMd: string,
  options?: ResolveTransclusionsOptions,
): ResolveTransclusionsResult {
  const mode = options?.mode ?? "living";
  const seenBlockHashes = options?.seenBlockHashes ?? new Set<string>();
  const stack = options?.stack ? [...options.stack] : [];
  const hostSplit: CorpusSplit = options?.hostSplit ?? "pretrain";

  const directives = parseTransclusionDirectives(bodyMd);
  if (directives.length === 0) {
    return { resolvedMd: bodyMd, blocks: [], lockEntries: [], brokenCount: 0 };
  }

  const blocks: ResolvedTransclusionBlock[] = [];
  const lockEntries: CorpusLockEntry[] = [];
  let brokenCount = 0;

  const replacementByRaw = new Map<string, string[]>();
  for (const directive of directives) {
    const { block, nestedBrokenCount } = resolveDirective(
      database,
      directive,
      hostSplit,
      mode,
      seenBlockHashes,
      stack,
      lockEntries,
    );
    blocks.push(block);
    if (block.status !== "ok") {
      brokenCount += 1;
    }
    brokenCount += nestedBrokenCount;

    const queue = replacementByRaw.get(directive.raw) ?? [];
    queue.push(block.renderedMd);
    replacementByRaw.set(directive.raw, queue);
  }

  // Replace directives line-by-line outside fenced code blocks in exact appearance order
  const lines = bodyMd.split(/\r?\n/);
  const outLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (ch === fenceChar && marker.length >= fenceLen && (fenceMatch[2] ?? "").trim() === "") {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      outLines.push(line);
      continue;
    }

    if (inFence) {
      outLines.push(line);
      continue;
    }

    const replacedLine = line.replace(/!\[\[([^\]]+)\]\]/g, (fullMatch) => {
      const queue = replacementByRaw.get(fullMatch);
      if (queue && queue.length > 0) {
        return queue.shift() ?? fullMatch;
      }
      return fullMatch;
    });
    outLines.push(replacedLine);
  }

  return {
    resolvedMd: outLines.join("\n"),
    blocks,
    lockEntries,
    brokenCount,
  };
}

/**
 * Resolves all transclusion directives in a persisted wiki article by slug.
 */
export function resolveArticleTransclusions(
  database: LibraryDatabase,
  slug: string,
  options?: ResolveTransclusionsOptions,
): ResolveTransclusionsResult {
  const article = getWikiArticleBySlug(database, slug);
  if (!article) {
    return {
      resolvedMd: "",
      blocks: [],
      lockEntries: [],
      brokenCount: 0,
    };
  }

  const stack = options?.stack ? [...options.stack] : [article.slug];
  if (stack.length === 0) {
    stack.push(article.slug);
  }

  return resolveMarkdownTransclusions(database, article.bodyMd, {
    mode: options?.mode,
    seenBlockHashes: options?.seenBlockHashes,
    stack,
    hostSplit: options?.hostSplit ?? article.split,
  });
}

/**
 * Synthesizes a virtual encyclopedia page from matching Q&A threads, packages, and RLVR entries
 * when no `.md` row exists in `wiki_articles`.
 */
export function buildVirtualStubArticle(database: LibraryDatabase, domain: string, slug: string): WikiArticleRecord {
  const cleanDomain = domain.trim().toLowerCase();
  const cleanSubSlug = slug.trim();
  const fullSlug = cleanSubSlug.includes("/") ? cleanSubSlug : `${cleanDomain}/${cleanSubSlug}`;
  const topicTerm = (cleanSubSlug.split("/").pop() ?? cleanSubSlug).replace(/[-_]+/g, " ").trim();
  const likeTerm = `%${topicTerm.toLowerCase()}%`;

  const qaRows = database.db
    .prepare(
      `SELECT id, title, status, upvotes, split
       FROM qa_threads
       WHERE split != 'rlvr-eval-heldout'
         AND (wiki_slug = ? OR (LOWER(domain) = ? AND (LOWER(title) LIKE ? OR LOWER(body_md) LIKE ?)))
       ORDER BY upvotes DESC, updated_at DESC
       LIMIT 5`,
    )
    .all(fullSlug, cleanDomain, likeTerm, likeTerm) as Array<Record<string, unknown>>;

  const pkgRows = database.db
    .prepare(
      `SELECT name, description, license
       FROM packages
       WHERE LOWER(name) = ? OR LOWER(name) LIKE ? OR LOWER(COALESCE(description, '')) LIKE ?
       LIMIT 5`,
    )
    .all(cleanSubSlug.toLowerCase(), likeTerm, likeTerm) as Array<Record<string, unknown>>;

  const rlvrRows = database.db
    .prepare(
      `SELECT env_id, model_id, reward, hard_pass, certificate_id
       FROM rlvr_leaderboard_entries
       WHERE LOWER(env_id) = ? OR LOWER(env_id) LIKE ?
       ORDER BY reward DESC, timestamp_ms DESC
       LIMIT 5`,
    )
    .all(cleanSubSlug.toLowerCase(), likeTerm) as Array<Record<string, unknown>>;

  const humanTitle =
    topicTerm
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ") || fullSlug;

  const sections: string[] = [
    `# ${humanTitle}`,
    `> Virtual encyclopedia stub for \`${fullSlug}\` in domain **${cleanDomain}**. This page is synthesized on demand from verified Q&A threads, registry packages, and RLVR benchmarks.`,
  ];

  if (qaRows.length > 0) {
    sections.push("## Related Branched Q&A");
    for (const qa of qaRows) {
      sections.push(
        `- **${String(qa["title"])}** (\`sft:${String(qa["id"])}\`, status: ${String(qa["status"])}, upvotes: ${Number(qa["upvotes"])})`,
      );
      sections.push(`![[sft:${String(qa["id"])}]]`);
    }
  }

  if (pkgRows.length > 0) {
    sections.push("## Related Packages");
    for (const pkg of pkgRows) {
      const desc = pkg["description"] ? ` — ${String(pkg["description"])}` : "";
      sections.push(`- \`${String(pkg["name"])}\`${desc}`);
    }
  }

  if (rlvrRows.length > 0) {
    sections.push("## RLVR Benchmark Coverage");
    for (const r of rlvrRows) {
      sections.push(
        `- \`${String(r["env_id"])}\` — model \`${String(r["model_id"])}\`, reward ${Number(r["reward"]).toFixed(3)}, hard_pass=${Boolean(Number(r["hard_pass"]))}`,
      );
    }
  }

  if (qaRows.length === 0 && pkgRows.length === 0 && rlvrRows.length === 0) {
    sections.push(
      "## Overview",
      `No canonical article has been authored yet for \`${fullSlug}\`. Propose an edit or distill a verified Q&A thread to graduate this topic to an indexed article.`,
    );
  }

  const bodyMd = sections.join("\n\n");
  const contentSha256 = sha256Hex(bodyMd);
  const nowIso = new Date().toISOString();

  return {
    slug: fullSlug,
    spaceId: null,
    spaceNamespace: null,
    spaceSlug: null,
    filePath: `wiki/${fullSlug}.md`,
    commitSha: contentSha256.slice(0, 12),
    title: humanTitle,
    summary: `Virtual stub synthesized for ${fullSlug}`,
    domain: cleanDomain,
    bodyMd,
    split: "pretrain",
    tier: "virtual",
    license: "CC-BY-SA-4.0",
    tokenCount: estimateTokenCount(bodyMd),
    densityScore: computeDensityScore(bodyMd),
    contentSha256,
    citations: [],
    isAiAssisted: false,
    updatedAt: nowIso,
  };
}

function extractFirstH1(md: string): string | null {
  const match = md.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || null;
}

/**
 * Indexes/upserts a wiki article (with optional YAML frontmatter) and refreshes `wiki_transclusions`.
 */
export function indexWikiArticle(
  database: LibraryDatabase,
  input: IndexWikiArticleInput,
): { article: WikiArticleRecord; transclusions: ResolvedTransclusionBlock[] } {
  const { frontmatter, bodyMd } = parseYamlFrontmatter(input.bodyMd);
  const cleanBodyMd = bodyMd.trim();
  const slug = input.slug.trim();

  const fmDomain = typeof frontmatter["domain"] === "string" ? frontmatter["domain"].trim() : undefined;
  const domain = input.domain?.trim() || fmDomain || (slug.includes("/") ? slug.split("/")[0]!.trim() : "general");

  const fmTitle = typeof frontmatter["title"] === "string" ? frontmatter["title"].trim() : undefined;
  const title = input.title?.trim() || fmTitle || extractFirstH1(cleanBodyMd) || slug;

  const fmSummary = typeof frontmatter["summary"] === "string" ? frontmatter["summary"].trim() : undefined;
  const summary = input.summary !== undefined ? input.summary : (fmSummary ?? null);

  const fmSplit = typeof frontmatter["split"] === "string" ? frontmatter["split"].trim() : undefined;
  const candidateSplit = (input.split ?? fmSplit ?? "pretrain") as CorpusSplit;
  const split: CorpusSplit = VALID_SPLITS.has(candidateSplit) ? candidateSplit : "pretrain";

  const fmTier = typeof frontmatter["tier"] === "string" ? frontmatter["tier"].trim() : undefined;
  const candidateTier = (input.tier ?? fmTier ?? "draft") as WikiTier;
  const tier: WikiTier = VALID_TIERS.has(candidateTier) ? candidateTier : "draft";

  const fmLicense = typeof frontmatter["license"] === "string" ? frontmatter["license"].trim() : undefined;
  const license = input.license?.trim() || fmLicense || "CC-BY-SA-4.0";

  const fmSpaceId = typeof frontmatter["spaceId"] === "string" ? frontmatter["spaceId"].trim() : undefined;
  const spaceId = input.spaceId !== undefined ? input.spaceId : (fmSpaceId ?? null);

  const fmSpaceNs =
    typeof frontmatter["spaceNamespace"] === "string" ? frontmatter["spaceNamespace"].trim() : undefined;
  const spaceNamespace = input.spaceNamespace !== undefined ? input.spaceNamespace : (fmSpaceNs ?? null);

  const fmSpaceSlug = typeof frontmatter["spaceSlug"] === "string" ? frontmatter["spaceSlug"].trim() : undefined;
  const spaceSlug = input.spaceSlug !== undefined ? input.spaceSlug : (fmSpaceSlug ?? null);

  const filePath = input.filePath?.trim() || `wiki/${slug}.md`;
  const contentSha256 = sha256Hex(cleanBodyMd);
  const commitSha = input.commitSha?.trim() || contentSha256.slice(0, 12);

  const fmCitations = Array.isArray(frontmatter["citations"])
    ? frontmatter["citations"].map((c) => String(c).trim()).filter(Boolean)
    : [];
  const inputCitations = (input.citations ?? []).map((c) => c.trim()).filter(Boolean);
  const directiveCitations = parseTransclusionDirectives(cleanBodyMd)
    .filter((d) => d.kind === "cite")
    .map((d) => d.ref);
  const citations = Array.from(new Set([...inputCitations, ...fmCitations, ...directiveCitations]));

  const isAiAssisted =
    input.isAiAssisted !== undefined
      ? input.isAiAssisted
      : Boolean(frontmatter["isAiAssisted"] ?? frontmatter["is_ai_assisted"] ?? false);

  const tokenCount = estimateTokenCount(cleanBodyMd);
  const densityScore = computeDensityScore(cleanBodyMd);

  database.db
    .prepare(
      `INSERT INTO wiki_articles (
        slug, space_id, space_namespace, space_slug, file_path, commit_sha,
        title, summary, domain, body_md, split, tier, license,
        token_count, density_score, content_sha256, citations_json, is_ai_assisted, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(slug) DO UPDATE SET
        space_id = excluded.space_id,
        space_namespace = excluded.space_namespace,
        space_slug = excluded.space_slug,
        file_path = excluded.file_path,
        commit_sha = excluded.commit_sha,
        title = excluded.title,
        summary = excluded.summary,
        domain = excluded.domain,
        body_md = excluded.body_md,
        split = excluded.split,
        tier = excluded.tier,
        license = excluded.license,
        token_count = excluded.token_count,
        density_score = excluded.density_score,
        content_sha256 = excluded.content_sha256,
        citations_json = excluded.citations_json,
        is_ai_assisted = excluded.is_ai_assisted,
        updated_at = datetime('now')`,
    )
    .run(
      slug,
      spaceId,
      spaceNamespace,
      spaceSlug,
      filePath,
      commitSha,
      title,
      summary,
      domain,
      cleanBodyMd,
      split,
      tier,
      license,
      tokenCount,
      densityScore,
      contentSha256,
      JSON.stringify(citations),
      isAiAssisted ? 1 : 0,
    );

  // Refresh outgoing transclusions for this host article
  database.db.prepare(`DELETE FROM wiki_transclusions WHERE host_slug = ?`).run(slug);

  const resolved = resolveArticleTransclusions(database, slug, { mode: "living" });
  const insertTransStmt = database.db.prepare(
    `INSERT INTO wiki_transclusions (
      host_slug, directive_raw, target_kind, target_ref, target_anchor,
      pinned_version, resolved_sha256, resolved_split, resolved_license, status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );

  for (const block of resolved.blocks) {
    insertTransStmt.run(
      slug,
      block.directive.raw,
      block.directive.kind,
      block.directive.ref,
      block.directive.anchor,
      block.directive.pinnedVersion,
      block.blockSha256,
      block.resolvedSplit,
      block.resolvedLicense,
      block.status,
    );
  }

  // Reconcile any existing redlinks from other articles pointing to this newly indexed slug
  database.db
    .prepare(
      `UPDATE wiki_transclusions
       SET status = CASE
             WHEN ? = 'rlvr-eval-heldout'
               AND COALESCE((SELECT split FROM wiki_articles WHERE slug = wiki_transclusions.host_slug), 'pretrain') != 'rlvr-eval-heldout'
               THEN 'split_violation'
             ELSE 'ok'
           END,
           resolved_sha256 = ?,
           resolved_split = ?,
           resolved_license = ?,
           updated_at = datetime('now')
       WHERE target_kind = 'wiki' AND target_ref = ? AND status = 'missing_target'`,
    )
    .run(split, contentSha256, split, license, slug);

  const article = getWikiArticleBySlug(database, slug)!;
  return { article, transclusions: resolved.blocks };
}
