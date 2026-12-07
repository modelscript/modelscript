// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SparqlQuad, SparqlTerm, SparqlTripleSource } from "@modelscript/sparql";
import type { Literal, NamedNode, Quad, Source, Term } from "@rdfjs/types";
import type { Database } from "better-sqlite3";
import { DataFactory } from "n3";
import { Readable } from "node:stream";
import type { ClassRow, ComponentRow, ModifierRow } from "./database.js";

const { namedNode, literal, quad } = DataFactory;

const NS = "https://modelica.org/ontology#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const IOF_MFG_NS = "https://spec.industrialontologies.org/ontology/mfg/";

/**
 * An RDF/JS Source that executes bulk JOIN SQLite queries once per source instance
 * and serves triple pattern matches from indexed quads without hitting SQLite variable limits.
 */
export class SqliteRdfSource implements Source {
  readonly #db: Database;
  readonly #libraryName: string;
  readonly #libraryVersion: string;
  readonly #libPrefix: string;
  #allQuads: Quad[] | null = null;
  #bySubject: Map<string, Quad[]> | null = null;
  #byPredicate: Map<string, Quad[]> | null = null;
  #byObject: Map<string, Quad[]> | null = null;

  constructor(db: Database, libraryName: string, libraryVersion: string) {
    this.#db = db;
    this.#libraryName = libraryName;
    this.#libraryVersion = libraryVersion;
    this.#libPrefix = `urn:modelica:${libraryName}:${libraryVersion}:`;
  }

  /**
   * Comunica uses this to retrieve matching quads.
   */
  match(subject?: Term | null, predicate?: Term | null, object?: Term | null): Readable {
    const stream = new Readable({
      objectMode: true,
      read() {},
    });

    setImmediate(() => {
      try {
        this.#executeMatch(stream, subject, predicate, object);
        stream.push(null);
      } catch (err) {
        stream.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return stream;
  }

  #ensureLoaded(): void {
    if (this.#allQuads !== null) {
      return;
    }

    const allQuads: Quad[] = [];
    const bySubject = new Map<string, Quad[]>();
    const byPredicate = new Map<string, Quad[]>();
    const byObject = new Map<string, Quad[]>();

    const addQuad = (s: string, p: string, o: NamedNode | Literal) => {
      const q = quad(namedNode(s), namedNode(p), o);
      allQuads.push(q);
      const sList = bySubject.get(s);
      if (sList) sList.push(q);
      else bySubject.set(s, [q]);
      const pList = byPredicate.get(p);
      if (pList) pList.push(q);
      else byPredicate.set(p, [q]);
      const oList = byObject.get(o.value);
      if (oList) oList.push(q);
      else byObject.set(o.value, [q]);
    };

    const emitUri = (s: string, p: string, oStr: string) => addQuad(s, p, namedNode(oStr));
    const emitLit = (s: string, p: string, oStr: string) => addQuad(s, p, literal(oStr));

    // Emit manufacturing capability triples (independent of Modelica classes)
    try {
      const mfgRow = this.#db
        .prepare(
          `SELECT kind, taxonomy_json, provides_json, targets_json, tolerance_min_mm, roughness_min_um, max_power_kw, max_temp_k, max_spindle_rpm, certified
           FROM manufacturing_capabilities
           WHERE package_name = ? AND version = ?`,
        )
        .get(this.#libraryName, this.#libraryVersion) as
        | {
            kind: string;
            taxonomy_json: string | null;
            provides_json: string | null;
            targets_json: string | null;
            tolerance_min_mm: number | null;
            roughness_min_um: number | null;
            max_power_kw: number | null;
            max_temp_k: number | null;
            max_spindle_rpm: number | null;
            certified: number;
          }
        | undefined;

      if (mfgRow) {
        const pkgUri = `${this.#libPrefix}package`;
        const typeMap: Record<string, string> = {
          ump: `${IOF_MFG_NS}UnitManufacturingProcess`,
          material: `${IOF_MFG_NS}RawMaterial`,
          tool: `${IOF_MFG_NS}ManufacturingResource`,
          "process-plan": `${IOF_MFG_NS}ProcessPlan`,
        };
        emitUri(pkgUri, RDF_TYPE, typeMap[mfgRow.kind] ?? `${IOF_MFG_NS}UnitManufacturingProcess`);

        const parseStrArr = (raw: string | null): string[] => {
          if (!raw) return [];
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
          } catch {
            return [];
          }
        };

        for (const trait of parseStrArr(mfgRow.provides_json)) {
          emitLit(pkgUri, `${IOF_MFG_NS}provides_trait`, trait);
        }
        for (const code of parseStrArr(mfgRow.taxonomy_json)) {
          emitLit(pkgUri, `${IOF_MFG_NS}taxonomy_code`, code);
        }
        for (const target of parseStrArr(mfgRow.targets_json)) {
          emitLit(pkgUri, `${IOF_MFG_NS}execution_target`, target);
        }
        if (mfgRow.tolerance_min_mm !== null) {
          emitLit(pkgUri, `${IOF_MFG_NS}tolerance_min_mm`, String(mfgRow.tolerance_min_mm));
        }
        if (mfgRow.roughness_min_um !== null) {
          emitLit(pkgUri, `${IOF_MFG_NS}roughness_min_um`, String(mfgRow.roughness_min_um));
        }
        if (mfgRow.max_power_kw !== null) {
          emitLit(pkgUri, `${IOF_MFG_NS}max_power_kw`, String(mfgRow.max_power_kw));
        }
        if (mfgRow.max_temp_k !== null) {
          emitLit(pkgUri, `${IOF_MFG_NS}max_temp_k`, String(mfgRow.max_temp_k));
        }
        if (mfgRow.max_spindle_rpm !== null) {
          emitLit(pkgUri, `${IOF_MFG_NS}max_spindle_rpm`, String(mfgRow.max_spindle_rpm));
        }
        if (mfgRow.certified === 1) {
          emitLit(pkgUri, `${IOF_MFG_NS}certified`, "true");
        }
      }
    } catch {
      // manufacturing_capabilities table may not exist in legacy unit-test DBs
    }

    // Emit Federated Encyclopedia Wiki, Transclusion & Q&A triples
    try {
      const wikiRows = this.#db
        .prepare(
          `SELECT slug, title, domain, split, tier, license, commit_sha
           FROM wiki_articles
           LIMIT 500`,
        )
        .all() as Array<{
        slug: string;
        title: string;
        domain: string;
        split: string;
        tier: string;
        license: string;
        commit_sha: string;
      }>;
      for (const w of wikiRows) {
        const wikiUri = `urn:modelscript:wiki:${w.slug}`;
        const conceptUri = `${NS}concept/${w.slug}`;
        emitUri(wikiUri, RDF_TYPE, `${NS}WikiArticle`);
        emitUri(wikiUri, `${NS}aboutConcept`, conceptUri);
        emitLit(wikiUri, `${NS}title`, w.title);
        emitLit(wikiUri, `${NS}domain`, w.domain);
        emitLit(wikiUri, `${NS}split`, w.split);
        emitLit(wikiUri, `${NS}tier`, w.tier);
        emitLit(wikiUri, `${NS}license`, w.license);
        emitLit(wikiUri, `${NS}commitSha`, w.commit_sha);
        if (w.split === "rlvr-train" || w.split === "rlvr-eval-heldout") {
          emitUri(conceptUri, `${NS}hasRlvrTask`, wikiUri);
        }
      }

      const transRows = this.#db
        .prepare(
          `SELECT host_slug, target_kind, target_ref, status
           FROM wiki_transclusions
           WHERE status = 'ok'
           LIMIT 1000`,
        )
        .all() as Array<{ host_slug: string; target_kind: string; target_ref: string; status: string }>;
      for (const t of transRows) {
        emitUri(
          `urn:modelscript:wiki:${t.host_slug}`,
          `${NS}transcludes`,
          `urn:modelscript:${t.target_kind}:${t.target_ref}`,
        );
      }

      const qaRows = this.#db
        .prepare(
          `SELECT id, wiki_slug, domain, status, split
           FROM qa_threads
           LIMIT 500`,
        )
        .all() as Array<{ id: string; wiki_slug: string | null; domain: string; status: string; split: string }>;
      for (const q of qaRows) {
        const qaUri = `urn:modelscript:qa:${q.id}`;
        emitUri(qaUri, RDF_TYPE, `${NS}QaThread`);
        emitLit(qaUri, `${NS}domain`, q.domain);
        emitLit(qaUri, `${NS}status`, q.status);
        if (q.wiki_slug) {
          emitUri(`urn:modelscript:wiki:${q.wiki_slug}`, `${NS}hasQA`, qaUri);
          emitUri(qaUri, `${NS}aboutConcept`, `${NS}concept/${q.wiki_slug}`);
        }
        if (q.split === "rlvr-train" || q.split === "rlvr-eval-heldout") {
          emitUri(qaUri, `${NS}hasRlvrTask`, qaUri);
        }
      }
    } catch {
      // Encyclopedia tables may not exist in legacy unit-test DBs
    }

    const classes = this.#db
      .prepare(
        `SELECT id, class_name, class_kind, description
         FROM classes
         WHERE library_name = ? AND library_version = ?`,
      )
      .all(this.#libraryName, this.#libraryVersion) as ClassRow[];

    if (classes.length === 0) {
      this.#allQuads = allQuads;
      this.#bySubject = bySubject;
      this.#byPredicate = byPredicate;
      this.#byObject = byObject;
      return;
    }

    const extendsRows = this.#db
      .prepare(
        `SELECT e.class_id, e.base_class
         FROM extends e
         JOIN classes c ON c.id = e.class_id
         WHERE c.library_name = ? AND c.library_version = ?`,
      )
      .all(this.#libraryName, this.#libraryVersion) as { class_id: number; base_class: string }[];

    const componentsRows = this.#db
      .prepare(
        `SELECT comp.id, comp.class_id, comp.component_name, comp.type_name, comp.description, comp.causality, comp.variability
         FROM components comp
         JOIN classes c ON c.id = comp.class_id
         WHERE c.library_name = ? AND c.library_version = ?`,
      )
      .all(this.#libraryName, this.#libraryVersion) as ComponentRow[];

    const modifiersRows = this.#db
      .prepare(
        `SELECT m.component_id, m.modifier_name, m.modifier_value
         FROM modifiers m
         JOIN components comp ON comp.id = m.component_id
         JOIN classes c ON c.id = comp.class_id
         WHERE c.library_name = ? AND c.library_version = ?`,
      )
      .all(this.#libraryName, this.#libraryVersion) as ModifierRow[];

    const extendsByClass = new Map<number, string[]>();
    for (const row of extendsRows) {
      const list = extendsByClass.get(row.class_id);
      if (list) list.push(row.base_class);
      else extendsByClass.set(row.class_id, [row.base_class]);
    }

    const modsByComp = new Map<number, ModifierRow[]>();
    for (const row of modifiersRows) {
      const list = modsByComp.get(row.component_id);
      if (list) list.push(row);
      else modsByComp.set(row.component_id, [row]);
    }

    const compsByClass = new Map<number, ComponentRow[]>();
    for (const row of componentsRows) {
      const list = compsByClass.get(row.class_id);
      if (list) list.push(row);
      else compsByClass.set(row.class_id, [row]);
    }

    for (const cls of classes) {
      const classUri = `${this.#libPrefix}${cls.class_name}`;
      emitUri(classUri, `${NS}type`, `${NS}Class`);
      emitLit(classUri, `${NS}className`, cls.class_name);
      emitLit(classUri, `${NS}classKind`, cls.class_kind);
      if (cls.description) {
        emitLit(classUri, `${NS}description`, cls.description);
      }

      const bases = extendsByClass.get(cls.id) || [];
      for (const base of bases) {
        emitUri(classUri, `${NS}extends`, `${this.#libPrefix}${base}`);
      }

      const comps = compsByClass.get(cls.id) || [];
      for (const comp of comps) {
        const compUri = `${classUri}.${comp.component_name}`;
        emitUri(classUri, `${NS}hasComponent`, compUri);
        emitUri(compUri, `${NS}type`, `${NS}Component`);
        emitLit(compUri, `${NS}componentName`, comp.component_name);
        emitLit(compUri, `${NS}typeName`, comp.type_name);
        if (comp.description) {
          emitLit(compUri, `${NS}description`, comp.description);
        }
        if (comp.causality) {
          emitLit(compUri, `${NS}causality`, comp.causality);
        }
        if (comp.variability) {
          emitLit(compUri, `${NS}variability`, comp.variability);
        }

        const mods = modsByComp.get(comp.id) || [];
        for (const mod of mods) {
          const modUri = `${compUri}.${mod.modifier_name}`;
          emitUri(compUri, `${NS}hasModifier`, modUri);
          emitUri(modUri, `${NS}type`, `${NS}Modifier`);
          emitLit(modUri, `${NS}modifierName`, mod.modifier_name);
          if (mod.modifier_value !== null) {
            emitLit(modUri, `${NS}modifierValue`, mod.modifier_value);
          }
        }
      }
    }

    this.#allQuads = allQuads;
    this.#bySubject = bySubject;
    this.#byPredicate = byPredicate;
    this.#byObject = byObject;
  }

  /**
   * Exposes this SQLite RDF source directly as a native `@modelscript/sparql` `SparqlTripleSource`
   * (zero Comunica overhead, using the in-memory SPO / POS / OSP maps).
   */
  asSparqlSource(): SparqlTripleSource {
    return {
      match: (
        subject?: Exclude<SparqlTerm, { termType: "Variable" }> | null,
        predicate?: { termType: "NamedNode"; value: string } | null,
        object?: Exclude<SparqlTerm, { termType: "Variable" }> | null,
      ): Iterable<SparqlQuad> => {
        this.#ensureLoaded();
        const sValue = subject?.value;
        const pValue = predicate?.value;
        const oValue = object?.value;

        let candidates: Quad[];
        if (sValue) {
          candidates = this.#bySubject?.get(sValue) ?? [];
        } else if (oValue) {
          candidates = this.#byObject?.get(oValue) ?? [];
        } else if (pValue) {
          candidates = this.#byPredicate?.get(pValue) ?? [];
        } else {
          candidates = this.#allQuads ?? [];
        }

        const out: SparqlQuad[] = [];
        for (const q of candidates) {
          if (sValue && q.subject.value !== sValue) continue;
          if (pValue && q.predicate.value !== pValue) continue;
          if (oValue && q.object.value !== oValue) continue;
          const oTerm: Exclude<SparqlTerm, { termType: "Variable" }> =
            q.object.termType === "NamedNode"
              ? { termType: "NamedNode", value: q.object.value }
              : q.object.termType === "BlankNode"
                ? { termType: "BlankNode", value: q.object.value }
                : {
                    termType: "Literal",
                    value: q.object.value,
                    datatype: q.object.termType === "Literal" ? q.object.datatype?.value : undefined,
                    language: q.object.termType === "Literal" ? q.object.language || undefined : undefined,
                  };
          out.push({
            subject: { termType: "NamedNode", value: q.subject.value },
            predicate: { termType: "NamedNode", value: q.predicate.value },
            object: oTerm,
          });
        }
        return out;
      },
    };
  }

  #executeMatch(stream: Readable, subject?: Term | null, predicate?: Term | null, object?: Term | null): void {
    this.#ensureLoaded();

    const sValue = subject?.value;
    const pValue = predicate?.value;
    const oValue = object?.value;

    let candidates: Quad[];
    if (sValue) {
      candidates = this.#bySubject?.get(sValue) ?? [];
    } else if (oValue) {
      candidates = this.#byObject?.get(oValue) ?? [];
    } else if (pValue) {
      candidates = this.#byPredicate?.get(pValue) ?? [];
    } else {
      candidates = this.#allQuads ?? [];
    }

    for (const q of candidates) {
      if (sValue && q.subject.value !== sValue) continue;
      if (pValue && q.predicate.value !== pValue) continue;
      if (oValue && object && !q.object.equals(object)) continue;
      stream.push(q);
    }
  }
}

export interface SqliteRdfSourceCacheOptions {
  /** Maximum number of library@version RDF graphs held in memory (default: 16). */
  maxEntries?: number | undefined;
  /** Time-to-live in milliseconds before a cached graph is re-materialized (default: 60_000). */
  ttlMs?: number | undefined;
}

interface RdfCacheEntry {
  source: SqliteRdfSource;
  expiresAt: number;
}

/**
 * Bounded LRU + TTL cache for `SqliteRdfSource` instances keyed by `${libraryName}@${version}`.
 * Prevents repeated SPARQL HTTP requests from re-materializing the entire library into JS Maps.
 */
export class SqliteRdfSourceCache {
  readonly #db: Database;
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  readonly #cache = new Map<string, RdfCacheEntry>();

  constructor(db: Database, options?: SqliteRdfSourceCacheOptions) {
    this.#db = db;
    this.#maxEntries = Math.max(1, options?.maxEntries ?? 16);
    this.#ttlMs = Math.max(0, options?.ttlMs ?? 60_000);
  }

  get(libraryName: string, version: string): SqliteRdfSource {
    const key = `${libraryName}@${version}`;
    const now = Date.now();
    const existing = this.#cache.get(key);
    if (existing) {
      if (existing.expiresAt > now) {
        // Refresh LRU recency by moving key to the end of the Map
        this.#cache.delete(key);
        this.#cache.set(key, existing);
        return existing.source;
      }
      this.#cache.delete(key);
    }

    if (this.#cache.size >= this.#maxEntries) {
      for (const [k, entry] of this.#cache.entries()) {
        if (entry.expiresAt <= now) {
          this.#cache.delete(k);
        }
      }
      while (this.#cache.size >= this.#maxEntries) {
        const oldestKey = this.#cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.#cache.delete(oldestKey);
      }
    }

    const source = new SqliteRdfSource(this.#db, libraryName, version);
    this.#cache.set(key, { source, expiresAt: now + this.#ttlMs });
    return source;
  }

  invalidate(libraryName: string, version: string): boolean {
    return this.#cache.delete(`${libraryName}@${version}`);
  }

  clear(): void {
    this.#cache.clear();
  }

  get size(): number {
    return this.#cache.size;
  }
}
