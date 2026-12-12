// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import { type OfacConfig, resolveOfacConfig } from "./config.js";
import {
  extractBirthYear,
  jaroWinkler,
  normalizeEntityName,
  normalizeIdentifier,
  tokenSetSimilarity,
} from "./normalize.js";
import { getActiveOfacSnapshot } from "./sync.js";

export type OfacDecision = "clear" | "review" | "match";

export interface OfacScreeningIdentifierInput {
  type?: string;
  value: string;
}

export interface OfacScreeningInput {
  name?: string | null;
  entityType?: "individual" | "entity" | "vessel" | "aircraft" | "unknown";
  dob?: string | number | null;
  birthYear?: number | null;
  nationality?: string | null;
  country?: string | null;
  billingCountry?: string | null;
  locationCountry?: string | null;
  region?: string | null;
  addresses?: string[] | null;
  identifiers?: OfacScreeningIdentifierInput[] | null;
  checkpoint?: string;
  actorUserId?: number | null;
}

export interface OfacEntityMatch {
  entityId: string;
  source: "SDN" | "CONS";
  entityType: string;
  primaryName: string;
  matchedName: string;
  programs: string[];
  score: number;
  matchType: "hard_identifier" | "name_alias";
  reasons: string[];
}

export interface OfacScreeningResult {
  decision: OfacDecision;
  score: number;
  matchedEntityIds: string[];
  sources: string[];
  programs: string[];
  reasons: string[];
  matches: OfacEntityMatch[];
  embargoHit: boolean;
  snapshotId: string | null;
  auditId: number | null;
}

interface EntityRow {
  source: "SDN" | "CONS";
  entity_id: string;
  entity_type: string;
  primary_name: string;
  programs_json: string;
  dob_years_json: string;
  nationalities_json: string;
  countries_json: string;
}

function safeParseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class OfacScreeningService {
  readonly #db: Database.Database;
  readonly #config: OfacConfig;

  constructor(db: Database.Database, config?: OfacConfig) {
    this.#db = db;
    this.#config = config ?? resolveOfacConfig();
  }

  public screen(input: OfacScreeningInput): OfacScreeningResult {
    const active = getActiveOfacSnapshot(this.#db);
    const snapshotId = active?.snapshot_id ?? null;

    const reasons: string[] = [];
    const matchedEntityMap = new Map<string, OfacEntityMatch>();
    let maxScore = 0;
    let embargoHit = false;

    // 1. Comprehensive embargoed country / region check (from config, not hardcoded)
    const suppliedCountries = [input.country, input.billingCountry, input.locationCountry, input.nationality]
      .map((c) => (typeof c === "string" ? c.trim().toUpperCase() : ""))
      .filter(Boolean);
    for (const c of suppliedCountries) {
      if (this.#config.embargoedCountries.has(c)) {
        embargoHit = true;
        maxScore = Math.max(maxScore, 1.0);
        reasons.push(`Comprehensive OFAC embargoed jurisdiction: ${c}`);
      }
    }

    const regionCandidates = [input.region, ...(Array.isArray(input.addresses) ? input.addresses : [])]
      .map((r) => (typeof r === "string" ? r.trim().toUpperCase() : ""))
      .filter(Boolean);
    for (const r of regionCandidates) {
      for (const embReg of this.#config.embargoedRegions) {
        if (r === embReg || r.includes(embReg)) {
          embargoHit = true;
          maxScore = Math.max(maxScore, 1.0);
          reasons.push(`Comprehensive OFAC embargoed region: ${embReg}`);
        }
      }
    }

    if (snapshotId) {
      // 2. Exact normalized hard identifier check first
      const idInputs = Array.isArray(input.identifiers) ? input.identifiers : [];
      for (const ident of idInputs) {
        const norm = normalizeIdentifier(ident.value, ident.type);
        if (!norm) continue;
        const rows = this.#db
          .prepare(
            `SELECT i.source, i.entity_id, i.id_type, i.id_value,
                    e.entity_type, e.primary_name, e.programs_json
             FROM ofac_identifiers i
             JOIN ofac_entities e
               ON e.snapshot_id = i.snapshot_id AND e.source = i.source AND e.entity_id = i.entity_id
             WHERE i.snapshot_id = ? AND i.id_value_norm = ?`,
          )
          .all(snapshotId, norm) as Array<{
          source: "SDN" | "CONS";
          entity_id: string;
          id_type: string;
          id_value: string;
          entity_type: string;
          primary_name: string;
          programs_json: string;
        }>;

        for (const r of rows) {
          const key = `${r.source}:${r.entity_id}`;
          const programs = safeParseJsonArray<string>(r.programs_json);
          const reason = `Exact hard identifier match (${r.id_type}: ${r.id_value})`;
          reasons.push(reason);
          maxScore = Math.max(maxScore, 1.0);
          const existing = matchedEntityMap.get(key);
          if (existing) {
            existing.score = 1.0;
            existing.matchType = "hard_identifier";
            if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
          } else {
            matchedEntityMap.set(key, {
              entityId: r.entity_id,
              source: r.source,
              entityType: r.entity_type,
              primaryName: r.primary_name,
              matchedName: r.primary_name,
              programs,
              score: 1.0,
              matchType: "hard_identifier",
              reasons: [reason],
            });
          }
        }
      }

      // 3. Name / alias candidate retrieval (FTS5 with clean LIKE fallback) + Jaro-Winkler / token-set ranking
      const rawName = typeof input.name === "string" ? input.name.trim() : "";
      if (rawName) {
        const stripCorp = input.entityType !== "individual";
        const queryNorm = normalizeEntityName(rawName, stripCorp);
        if (queryNorm) {
          const candidates = this.fetchNameCandidates(snapshotId, queryNorm);
          const inputBirthYear = input.birthYear ?? extractBirthYear(input.dob);
          const inputCountries = new Set(
            [input.country, input.nationality, input.billingCountry, input.locationCountry]
              .map((c) => (typeof c === "string" ? c.trim().toUpperCase() : ""))
              .filter(Boolean),
          );

          for (const cand of candidates) {
            const jw = jaroWinkler(queryNorm, cand.name_norm);
            const tss = tokenSetSimilarity(queryNorm, cand.name_norm);
            let score = Math.max(jw, tss);
            if (score < 0.72) continue;

            const ent = this.#db
              .prepare(
                `SELECT source, entity_id, entity_type, primary_name, programs_json,
                        dob_years_json, nationalities_json, countries_json
                 FROM ofac_entities
                 WHERE snapshot_id = ? AND source = ? AND entity_id = ?
                 LIMIT 1`,
              )
              .get(snapshotId, cand.source, cand.entity_id) as EntityRow | undefined;

            if (!ent) continue;

            const candReasons: string[] = [`Name/alias similarity (${Math.round(score * 100)}% vs '${cand.name}')`];

            const entDobs = safeParseJsonArray<number>(ent.dob_years_json);
            if (inputBirthYear !== null && entDobs.length > 0) {
              if (entDobs.includes(inputBirthYear)) {
                score = Math.min(1.0, score + 0.08);
                candReasons.push(`Birth year match (${inputBirthYear})`);
              } else {
                // Adjust confidence slightly downward on DOB mismatch, but never auto-clear an ambiguous name hit
                score = Math.max(this.#config.reviewThreshold, score - 0.05);
                candReasons.push(
                  `Birth year differs (input ${inputBirthYear} vs list ${entDobs.join("/")}; not auto-cleared)`,
                );
              }
            }

            const entCountries = new Set([
              ...safeParseJsonArray<string>(ent.nationalities_json).map((x) => x.toUpperCase()),
              ...safeParseJsonArray<string>(ent.countries_json).map((x) => x.toUpperCase()),
            ]);
            if (inputCountries.size > 0 && entCountries.size > 0) {
              let countryHit: string | null = null;
              for (const ic of inputCountries) {
                if (entCountries.has(ic)) {
                  countryHit = ic;
                  break;
                }
              }
              if (countryHit) {
                score = Math.min(1.0, score + 0.06);
                candReasons.push(`Country/nationality match (${countryHit})`);
              }
            }

            score = Number(score.toFixed(4));
            if (score < this.#config.reviewThreshold) continue;

            maxScore = Math.max(maxScore, score);
            const key = `${ent.source}:${ent.entity_id}`;
            const existing = matchedEntityMap.get(key);
            if (!existing || score > existing.score) {
              matchedEntityMap.set(key, {
                entityId: ent.entity_id,
                source: ent.source,
                entityType: ent.entity_type,
                primaryName: ent.primary_name,
                matchedName: cand.name,
                programs: safeParseJsonArray<string>(ent.programs_json),
                score,
                matchType: existing?.matchType === "hard_identifier" ? "hard_identifier" : "name_alias",
                reasons: candReasons,
              });
            }
            for (const r of candReasons) {
              if (!reasons.includes(r)) reasons.push(r);
            }
          }
        }
      }
    }

    const matches = [...matchedEntityMap.values()].sort((a, b) => b.score - a.score);
    const matchedEntityIds = matches.map((m) => m.entityId);
    const sources = [...new Set(matches.map((m) => m.source))];
    const programs = [...new Set(matches.flatMap((m) => m.programs))];

    let decision: OfacDecision = "clear";
    if (
      embargoHit ||
      matches.some((m) => m.matchType === "hard_identifier") ||
      maxScore >= this.#config.matchThreshold
    ) {
      decision = "match";
    } else if (maxScore >= this.#config.reviewThreshold) {
      decision = "review";
    }

    // 4. Persist audit record for every check
    const auditId = this.recordAudit({
      snapshotId,
      input,
      decision,
      score: Number(maxScore.toFixed(4)),
      matchedEntityIds,
      reasons,
    });

    return {
      decision,
      score: Number(maxScore.toFixed(4)),
      matchedEntityIds,
      sources,
      programs,
      reasons,
      matches,
      embargoHit,
      snapshotId,
      auditId,
    };
  }

  private fetchNameCandidates(
    snapshotId: string,
    queryNorm: string,
  ): Array<{ source: "SDN" | "CONS"; entity_id: string; name: string; name_norm: string }> {
    const tokens = queryNorm
      .split(" ")
      .map((t) => t.replace(/[^a-z0-9]/g, ""))
      .filter((t) => t.length >= 2);

    if (tokens.length === 0) return [];

    // Try SQLite FTS5 first
    try {
      const ftsQuery = tokens.map((t) => `${t}*`).join(" OR ");
      const ftsRows = this.#db
        .prepare(
          `SELECT DISTINCT n.source, n.entity_id, n.name, n.name_norm
           FROM ofac_names_fts f
           JOIN ofac_names n
             ON n.snapshot_id = f.snapshot_id AND n.entity_id = f.entity_id AND n.source = f.source AND n.name_norm = f.name_norm
           WHERE f.snapshot_id = ? AND ofac_names_fts MATCH ?
           LIMIT 200`,
        )
        .all(snapshotId, ftsQuery) as Array<{
        source: "SDN" | "CONS";
        entity_id: string;
        name: string;
        name_norm: string;
      }>;
      if (ftsRows.length > 0) return ftsRows;
    } catch {
      // FTS5 unavailable or query syntax fallback -> use indexed LIKE below
    }

    // Fallback: indexed LIKE on prefix / significant tokens
    const firstTok = tokens[0]!;
    const prefix = firstTok.slice(0, Math.min(4, firstTok.length));
    return this.#db
      .prepare(
        `SELECT DISTINCT source, entity_id, name, name_norm
         FROM ofac_names
         WHERE snapshot_id = ? AND (name_norm LIKE ? OR name_norm LIKE ?)
         LIMIT 250`,
      )
      .all(snapshotId, `%${prefix}%`, `%${tokens[tokens.length - 1]!.slice(0, 4)}%`) as Array<{
      source: "SDN" | "CONS";
      entity_id: string;
      name: string;
      name_norm: string;
    }>;
  }

  private recordAudit(entry: {
    snapshotId: string | null;
    input: OfacScreeningInput;
    decision: OfacDecision;
    score: number;
    matchedEntityIds: string[];
    reasons: string[];
  }): number | null {
    try {
      const summary = {
        name: entry.input.name ?? null,
        entityType: entry.input.entityType ?? null,
        country: entry.input.country ?? entry.input.billingCountry ?? entry.input.locationCountry ?? null,
        identifierCount: Array.isArray(entry.input.identifiers) ? entry.input.identifiers.length : 0,
      };
      const info = this.#db
        .prepare(
          `INSERT INTO ofac_screening_audit (
            checked_at, snapshot_id, input_summary_json, decision, score,
            matched_entity_ids_json, reasons_json, checkpoint, actor_user_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          new Date().toISOString(),
          entry.snapshotId,
          JSON.stringify(summary),
          entry.decision,
          entry.score,
          JSON.stringify(entry.matchedEntityIds),
          JSON.stringify(entry.reasons),
          entry.input.checkpoint ?? null,
          entry.input.actorUserId ?? null,
        );
      return Number(info.lastInsertRowid);
    } catch {
      return null;
    }
  }
}
