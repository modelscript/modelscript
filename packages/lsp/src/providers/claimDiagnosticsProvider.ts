// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cross-Format Claim Diagnostic Provider for LSP & CLI.
 *
 * Evaluates BFO/IOF claim triples (`.modelscript/claims.jsonld`) against
 * formal engineering files (Modelica, SysML v2, SPICE, KiCad, STEP, etc.)
 * and emits diagnostics with clickable `relatedInformation` back to the
 * source PDF, Markdown spec, or email.
 */

import {
  convertClaimUnitValue,
  mergeClaimStores,
  normalizeClaimUnitValue,
  parseClaimStoreJsonLd,
  suggestVerifiedClaimRepair,
  type ClaimRecord,
  type ClaimStoreDocument,
  type VerifiedClaimRepairResult,
} from "@modelscript/ontology";
import type { LspRelatedInfoProjection } from "@modelscript/runtime";
import { Range, type CodeLens, type TextDocuments } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";

export {
  convertClaimUnitValue,
  normalizeClaimUnitValue,
  suggestVerifiedClaimRepair,
  type ClaimRecord,
  type ClaimStoreDocument,
  type VerifiedClaimRepairResult,
};

interface ClaimStoreFastIndex {
  byDocBase: Map<string, ClaimRecord[]>;
  byDocAndSymbol: Map<string, ClaimRecord[]>;
}

const storeDocIndexCache = new WeakMap<ClaimStoreDocument, ClaimStoreFastIndex>();
const diskStoreCache = new Map<string, { fingerprint: string; store: ClaimStoreDocument }>();

function getStoreFastIndex(store: ClaimStoreDocument): ClaimStoreFastIndex {
  let idx = storeDocIndexCache.get(store);
  if (!idx) {
    const byDocBase = new Map<string, ClaimRecord[]>();
    const byDocAndSymbol = new Map<string, ClaimRecord[]>();
    for (const rec of store.claims) {
      if (!rec.target) continue;
      const targetPath = normalizeDocPath(rec.target.symbolUri).replace(/^[a-z0-9_-]+:\/\//i, "");
      const base = targetPath.split("/").pop()?.toLowerCase();
      if (!base) continue;
      const docList = byDocBase.get(base) ?? [];
      docList.push(rec);
      byDocBase.set(base, docList);

      const symKey = `${base}::${rec.target.symbolName.toLowerCase()}`;
      const symList = byDocAndSymbol.get(symKey) ?? [];
      symList.push(rec);
      byDocAndSymbol.set(symKey, symList);
    }
    idx = { byDocBase, byDocAndSymbol };
    storeDocIndexCache.set(store, idx);
  }
  return idx;
}

function getClaimsForDocFast(store: ClaimStoreDocument, docUri: string): ClaimRecord[] {
  const docBase = normalizeDocPath(docUri).split("/").pop()?.toLowerCase();
  if (!docBase) return [];
  const candidates = getStoreFastIndex(store).byDocBase.get(docBase) ?? [];
  return candidates.filter((rec) => claimAppliesToDocument(rec, docUri));
}

function getClaimsForDocSymbolFast(store: ClaimStoreDocument, docUri: string, symbolName: string): ClaimRecord[] {
  const docBase = normalizeDocPath(docUri).split("/").pop()?.toLowerCase();
  if (!docBase || !symbolName) return [];
  const candidates = getStoreFastIndex(store).byDocAndSymbol.get(`${docBase}::${symbolName.toLowerCase()}`) ?? [];
  return candidates.filter((rec) => claimAppliesToDocument(rec, docUri));
}

export interface ClaimDiagnostic {
  claimId: string;
  code: "M9001" | "M9002" | "M9003";
  severity: "error" | "warning" | "info";
  source: "modelscript-claims";
  symbolName: string;
  symbolUri: string;
  line: number;
  column: number;
  length: number;
  message: string;
  sourceDocumentUri: string;
  sourceLineRange?: [number, number] | undefined;
  sourcePage?: number | undefined;
  sourceQuote: string;
  relatedInformation: LspRelatedInfoProjection[];
}

export interface ClaimStoreLoadResult {
  store: ClaimStoreDocument | null;
  workspaceDir: string | null;
  errors: Array<{ file: string; message: string }>;
}

export interface ClaimEvaluationOptions {
  /** Optional map of `source.uri -> current sha256` to detect stale claims when source docs change. */
  currentSourceHashes?: Record<string, string> | undefined;
}

function normalizeDocPath(uriOrPath: string): string {
  const withoutScheme = uriOrPath.replace(/^file:\/\//, "").split("#")[0] ?? uriOrPath;
  return withoutScheme.replace(/\\/g, "/");
}

function claimAppliesToDocument(claim: ClaimRecord, docUri: string): boolean {
  if (!claim.target) return false;
  const rawTarget = normalizeDocPath(claim.target.symbolUri).replace(/^[a-z0-9_-]+:\/\//i, "");
  const targetPath = rawTarget.replace(/^(?:\.\.?\/)+/, "");
  const normalizedDoc = normalizeDocPath(docUri).replace(/^(?:\.\.?\/)+/, "");
  if (
    normalizedDoc === targetPath ||
    normalizedDoc.endsWith(`/${targetPath}`) ||
    targetPath.endsWith(`/${normalizedDoc}`)
  ) {
    return true;
  }
  if (!rawTarget.includes("/")) {
    const targetBase = targetPath.split("/").pop();
    const docBase = normalizedDoc.split("/").pop();
    return Boolean(targetBase && docBase && targetBase === docBase);
  }
  return false;
}

function findSymbolPosition(content: string, symbolName: string): { line: number; column: number; length: number } {
  const lines = content.split(/\r?\n/);
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRegex = new RegExp(
    `(?:parameter|Real|Integer|Boolean|attribute|part|port|requirement|def)\\b.*\\b(${escaped})\\b`,
  );
  const wordRegex = new RegExp(`\\b(${escaped})\\b`);

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    const declMatch = declRegex.exec(lineText);
    if (declMatch && declMatch[1]) {
      const col = lineText.indexOf(declMatch[1]) + 1;
      return { line: i + 1, column: col, length: declMatch[1].length };
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    const wordMatch = wordRegex.exec(lineText);
    if (wordMatch && wordMatch[1]) {
      const col = wordMatch.index + 1;
      return { line: i + 1, column: col, length: wordMatch[1].length };
    }
  }

  return { line: 1, column: 1, length: Math.max(1, symbolName.length) };
}

function formatSourceLocation(rec: ClaimRecord): string {
  if (rec.anchor.page !== undefined) return `, p. ${rec.anchor.page}`;
  if (rec.anchor.lineRange) return `, L${rec.anchor.lineRange[0]}`;
  return "";
}

export class ClaimDiagnosticsProvider {
  /**
   * Evaluate all BFO/IOF claims in `store` that bind to `docUri` and emit
   * `ClaimDiagnostic[]` for conflicts (`M9001`) and stale source documents (`M9002`).
   */
  static evaluateDocument(
    docUri: string,
    content: string,
    store: ClaimStoreDocument,
    options?: ClaimEvaluationOptions,
  ): ClaimDiagnostic[] {
    const diagnostics: ClaimDiagnostic[] = [];
    const currentHashes = options?.currentSourceHashes;

    for (const rec of getClaimsForDocFast(store, docUri)) {
      if (!rec.target) continue;
      if (rec.verification.status === "waived") continue;

      const latestHash = currentHashes?.[rec.source.uri];
      const isStale =
        rec.verification.status === "stale" || (latestHash !== undefined && latestHash !== rec.source.sha256);

      if (!isStale && rec.verification.status !== "conflict") continue;

      const pos = findSymbolPosition(content, rec.target.symbolName);
      const srcLoc = formatSourceLocation(rec);
      const sourceLine0 = Math.max(0, (rec.anchor.lineRange?.[0] ?? 1) - 1);

      const relatedInformation: LspRelatedInfoProjection[] = [
        {
          location: {
            uri: rec.source.uri,
            range: {
              start: { line: sourceLine0, character: 0 },
              end: { line: sourceLine0, character: Math.max(1, rec.anchor.quote.length) },
            },
          },
          message: `Source claim: "${rec.anchor.quote}"`,
        },
      ];

      if (isStale) {
        diagnostics.push({
          claimId: rec.id,
          code: "M9002",
          severity: "warning",
          source: "modelscript-claims",
          symbolName: rec.target.symbolName,
          symbolUri: rec.target.symbolUri,
          line: pos.line,
          column: pos.column,
          length: pos.length,
          message: `Stale claim from ${rec.source.uri}${srcLoc}: source document changed since last verification. Run 'msx ingest' to re-verify.`,
          sourceDocumentUri: rec.source.uri,
          sourceLineRange: rec.anchor.lineRange,
          sourcePage: rec.anchor.page,
          sourceQuote: rec.anchor.quote,
          relatedInformation,
        });
        continue;
      }

      const detail = rec.verification.conflictSummary ?? rec.claim.statement;
      diagnostics.push({
        claimId: rec.id,
        code: "M9001",
        severity: "error",
        source: "modelscript-claims",
        symbolName: rec.target.symbolName,
        symbolUri: rec.target.symbolUri,
        line: pos.line,
        column: pos.column,
        length: pos.length,
        message: `Claim conflict (${rec.source.uri}${srcLoc}): "${rec.anchor.quote}" — ${detail}.`,
        sourceDocumentUri: rec.source.uri,
        sourceLineRange: rec.anchor.lineRange,
        sourcePage: rec.anchor.page,
        sourceQuote: rec.anchor.quote,
        relatedInformation,
      });
    }

    return diagnostics;
  }

  /**
   * Load `.modelscript/claims.jsonld` and/or sharded `.modelscript/claims/*.jsonld`
   * from open LSP documents (browser & desktop) or mtime-cached upward filesystem search,
   * recording per-file JSON-LD parse errors individually while merging valid stores.
   */
  static async loadStoreWithErrorsForDocument(
    docUri: string,
    documents?: Pick<TextDocuments<TextDocument>, "all">,
  ): Promise<ClaimStoreLoadResult> {
    try {
      const memDocs = (
        documents
          ?.all()
          .filter(
            (d) =>
              d.uri.endsWith("/.modelscript/claims.jsonld") ||
              (d.uri.includes("/.modelscript/claims/") && d.uri.endsWith(".jsonld")),
          ) ?? []
      ).sort((a, b) => a.uri.localeCompare(b.uri));
      if (memDocs.length > 0) {
        const validStores: ClaimStoreDocument[] = [];
        const errors: Array<{ file: string; message: string }> = [];
        for (const d of memDocs) {
          try {
            validStores.push(parseClaimStoreJsonLd(d.getText()));
          } catch (err: unknown) {
            errors.push({
              file: d.uri,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const firstPath = normalizeDocPath(memDocs[0]!.uri);
        const msIdx = firstPath.indexOf("/.modelscript");
        const workspaceDir = msIdx > 0 && !/^[a-z0-9_-]+:\/\//i.test(firstPath) ? firstPath.slice(0, msIdx) : null;
        const store =
          validStores.length === 0 ? null : validStores.length === 1 ? validStores[0]! : mergeClaimStores(validStores);
        return { store, workspaceDir, errors };
      }

      if (typeof process !== "undefined" && process.versions?.node) {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const docPath = docUri.startsWith("file://") ? docUri.slice(7) : docUri;
        let dir = path.dirname(docPath);
        for (let i = 0; i < 6; i++) {
          const msDir = path.join(dir, ".modelscript");
          const monoPath = path.join(msDir, "claims.jsonld");
          const shardsDir = path.join(msDir, "claims");
          const filesToLoad: string[] = [];
          if (fs.existsSync(monoPath)) filesToLoad.push(monoPath);
          if (fs.existsSync(shardsDir) && fs.statSync(shardsDir).isDirectory()) {
            for (const entry of fs.readdirSync(shardsDir)) {
              if (entry.endsWith(".jsonld")) filesToLoad.push(path.join(shardsDir, entry));
            }
          }
          if (filesToLoad.length > 0) {
            filesToLoad.sort();
            const fpParts = filesToLoad.map((f) => {
              const st = fs.statSync(f);
              return `${f}:${st.size}:${Math.floor(st.mtimeMs)}`;
            });
            const fingerprint = fpParts.join("|");
            const cached = diskStoreCache.get(msDir);
            if (cached && cached.fingerprint === fingerprint) {
              return { store: cached.store, workspaceDir: dir, errors: [] };
            }
            const validStores: ClaimStoreDocument[] = [];
            const errors: Array<{ file: string; message: string }> = [];
            for (const f of filesToLoad) {
              try {
                validStores.push(parseClaimStoreJsonLd(fs.readFileSync(f, "utf-8")));
              } catch (err: unknown) {
                errors.push({
                  file: f,
                  message: err instanceof Error ? err.message : String(err),
                });
              }
            }
            const merged =
              validStores.length === 0
                ? null
                : validStores.length === 1
                  ? validStores[0]!
                  : mergeClaimStores(validStores);
            if (errors.length === 0 && merged) {
              diskStoreCache.set(msDir, { fingerprint, store: merged });
            } else {
              diskStoreCache.delete(msDir);
            }
            return { store: merged, workspaceDir: dir, errors };
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
    } catch {
      // Non-fatal store load error
    }
    return { store: null, workspaceDir: null, errors: [] };
  }

  /**
   * Load `.modelscript/claims.jsonld` and/or sharded `.modelscript/claims/*.jsonld`
   * from open LSP documents (browser & desktop) or mtime-cached upward filesystem search.
   */
  static async loadStoreForDocument(
    docUri: string,
    documents?: Pick<TextDocuments<TextDocument>, "all">,
  ): Promise<ClaimStoreDocument | null> {
    const result = await ClaimDiagnosticsProvider.loadStoreWithErrorsForDocument(docUri, documents);
    return result.store;
  }

  /**
   * Compute current SHA-256 hashes for unique `rec.source.uri` files relative to
   * `workspaceDir`, using `(size, floor(mtimeMs))` stat-cache optimization when available.
   */
  static async computeCurrentSourceHashes(
    store: ClaimStoreDocument,
    workspaceDir: string | null,
  ): Promise<Record<string, string>> {
    const currentSourceHashes: Record<string, string> = {};
    if (typeof process !== "undefined" && process.versions?.node && workspaceDir) {
      try {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const crypto = await import("node:crypto");
        for (const rec of store.claims) {
          const srcUri = rec.source.uri;
          if (!srcUri || currentSourceHashes[srcUri] !== undefined) continue;
          const rawPath = srcUri.startsWith("file://") ? srcUri.slice(7) : srcUri;
          if (/^[a-z0-9+.-]+:\/\//i.test(rawPath)) continue;
          const candidatePath = path.resolve(workspaceDir, rawPath);
          if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
            const st = fs.statSync(candidatePath);
            if (
              rec.source.size !== undefined &&
              rec.source.mtimeMs !== undefined &&
              st.size === rec.source.size &&
              Math.floor(st.mtimeMs) === Math.floor(rec.source.mtimeMs)
            ) {
              currentSourceHashes[srcUri] = rec.source.sha256;
            } else {
              currentSourceHashes[srcUri] = crypto
                .createHash("sha256")
                .update(fs.readFileSync(candidatePath))
                .digest("hex");
            }
          }
        }
      } catch {
        // Non-fatal source hash computation error
      }
    }
    return currentSourceHashes;
  }

  /**
   * Emit always-on CodeLens badges above every symbol in `docUri` governed by
   * a BFO/IOF claim triple (pass, conflict, stale, or waived).
   */
  static getCodeLenses(docUri: string, content: string, store: ClaimStoreDocument): CodeLens[] {
    const bySymbol = new Map<string, ClaimRecord[]>();
    for (const rec of getClaimsForDocFast(store, docUri)) {
      if (!rec.target) continue;
      const list = bySymbol.get(rec.target.symbolName) ?? [];
      list.push(rec);
      bySymbol.set(rec.target.symbolName, list);
    }

    const lenses: CodeLens[] = [];
    for (const [symbolName, claims] of bySymbol.entries()) {
      const pos = findSymbolPosition(content, symbolName);
      const line0 = Math.max(0, pos.line - 1);
      const conflicts = claims.filter((c) => c.verification.status === "conflict");
      const stale = claims.filter((c) => c.verification.status === "stale");
      const primary = conflicts[0] ?? stale[0] ?? claims[0]!;
      const srcBase = primary.source.uri.split("/").pop() ?? primary.source.uri;
      const loc = formatSourceLocation(primary);

      const title =
        conflicts.length > 0
          ? `✗ ${conflicts.length} claim conflict(s) · ${srcBase}${loc}`
          : stale.length > 0
            ? `⚠ ${stale.length} stale claim(s) · ${srcBase}${loc}`
            : `✓ ${claims.length} claim(s) · ${srcBase}${loc}`;

      lenses.push({
        range: Range.create(line0, 0, line0, 0),
        command: {
          title,
          command: "modelscript.openClaimOverlay",
          arguments: [primary.source.uri],
        },
      });
    }

    return lenses;
  }

  /**
   * Build Markdown hover documentation for any symbol governed by BFO/IOF claims.
   */
  static getHoverMarkdown(docUri: string, symbolName: string, store: ClaimStoreDocument): string | null {
    if (!symbolName) return null;
    const matching = getClaimsForDocSymbolFast(store, docUri, symbolName);
    if (matching.length === 0) return null;

    const lines: string[] = ["**BFO/IOF Digital Thread Claims**"];
    for (const rec of matching) {
      const icon =
        rec.verification.status === "conflict"
          ? "✗"
          : rec.verification.status === "stale"
            ? "⚠"
            : rec.verification.status === "waived"
              ? "○"
              : "✓";
      const loc = formatSourceLocation(rec);
      const variantTag = rec.claim.variants?.length ? ` \`[${rec.claim.variants.join(", ")}]\`` : "";
      const almTag = rec.source.almRemote
        ? rec.source.almRemote.url
          ? ` · [${rec.source.almRemote.provider}:${rec.source.almRemote.externalId}](${rec.source.almRemote.url})`
          : ` · ${rec.source.almRemote.provider}:${rec.source.almRemote.externalId}`
        : "";
      lines.push(`- ${icon} **${rec.claim.statement}**${variantTag} _(${rec.source.uri}${loc})_${almTag}`);
      lines.push(`  > "${rec.anchor.quote}"`);
      if (rec.verification.conflictSummary) {
        lines.push(`  - Conflict: ${rec.verification.conflictSummary}`);
      } else if (rec.verification.waiverReason) {
        lines.push(`  - Waived: ${rec.verification.waiverReason}`);
      }
    }
    return lines.join("\n");
  }

  /**
   * Compute a verified neuro-symbolic parameter repair that satisfies ALL numeric
   * claims bound to the same target symbol in `store` (unit-normalized via `@modelscript/ontology`).
   */
  static suggestVerifiedRepair(
    claim: ClaimRecord,
    store: ClaimStoreDocument,
  ): { symbolName: string; proposedValue: number; unit?: string; verifiedAcrossClaims: number } | null {
    return suggestVerifiedClaimRepair(claim, store);
  }
}
