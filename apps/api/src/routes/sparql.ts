// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import {
  DEFAULT_CLAIM_JSONLD_CONTEXT,
  parseClaimStoreJsonLd,
  projectClaimStoreToOwl2Axioms,
  serializeClaimStoreJsonLd,
  type ClaimStoreDocument,
} from "@modelscript/ontology";
import {
  executeSparqlQuery,
  SparqlTimeoutError,
  type GenericSyntaxNode,
  type SparqlQuad,
  type SparqlTerm,
  type SparqlTripleSource,
} from "@modelscript/sparql";
import express, { Router as createRouter, type Request, type Response, type Router } from "express";
import { DataFactory, Writer } from "n3";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { SqliteRdfSourceCache } from "../database-rdf.js";
import type { LibraryDatabase } from "../database.js";
import { canUserAccessPackage, optionalAuth } from "../middleware/auth-middleware.js";
import { defaultApiLimiter, expensiveReadLimiter } from "../middleware/rate-limiter.js";

const require = createRequire(import.meta.url);

type SparqlQueryForm = "SELECT" | "ASK" | "CONSTRUCT" | "DESCRIBE" | "UNKNOWN";

/**
 * Strips leading `#` comments, `BASE <...>`, and `PREFIX ...: <...>` prologues
 * to reliably identify the W3C SPARQL 1.1 query form.
 */
export function detectSparqlQueryForm(query: string): SparqlQueryForm {
  let rest = query;
  while (rest.length > 0) {
    rest = rest.trimStart();
    if (rest.startsWith("#")) {
      const nl = rest.indexOf("\n");
      rest = nl === -1 ? "" : rest.slice(nl + 1);
      continue;
    }
    const prefixMatch = rest.match(/^PREFIX\s+[A-Za-z0-9_-]*:\s*<[^>]*>/i);
    if (prefixMatch) {
      rest = rest.slice(prefixMatch[0].length);
      continue;
    }
    const baseMatch = rest.match(/^BASE\s*<[^>]*>/i);
    if (baseMatch) {
      rest = rest.slice(baseMatch[0].length);
      continue;
    }
    break;
  }
  const head = rest.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase();
  if (head === "SELECT" || head === "ASK" || head === "CONSTRUCT" || head === "DESCRIBE") {
    return head;
  }
  return "UNKNOWN";
}

let cachedSparqlParserPromise: Promise<{ parse(text: string): { rootNode: GenericSyntaxNode } }> | null = null;

function getSparqlParser(): Promise<{ parse(text: string): { rootNode: GenericSyntaxNode } }> {
  if (!cachedSparqlParserPromise) {
    const wasmPath = require.resolve("@modelscript/sparql/parser.tables.bin");
    cachedSparqlParserPromise = createWasmParser(wasmPath).then(
      ({ parser }) => parser as unknown as { parse(text: string): { rootNode: GenericSyntaxNode } },
    );
  }
  return cachedSparqlParserPromise;
}

/**
 * Creates the Express router exposing W3C SPARQL 1.1 `SELECT`, `ASK`, `CONSTRUCT`, and `DESCRIBE`
 * query endpoints (`/api/v1/libraries/sparql?library=...&version=...`,
 * `/api/v1/libraries/:name/:version/sparql`, and
 * `/api/v1/libraries/:scope/:name/:version/sparql`) backed by `SqliteRdfSource` and our native
 * `@modelscript/sparql` WebAssembly GLR parser + algebra engine.
 */
function expandClaimCurie(iri: string, ctx: Record<string, string>): string {
  const colonIdx = iri.indexOf(":");
  if (colonIdx > 0 && !iri.includes("://")) {
    const prefix = iri.slice(0, colonIdx);
    const local = iri.slice(colonIdx + 1);
    const base = ctx[prefix] ?? DEFAULT_CLAIM_JSONLD_CONTEXT[prefix];
    if (base) return `${base}${local}`;
  }
  return iri;
}

function claimStoreToSparqlQuads(store: ClaimStoreDocument): SparqlQuad[] {
  const ctx = store["@context"] ?? DEFAULT_CLAIM_JSONLD_CONTEXT;
  const axioms = projectClaimStoreToOwl2Axioms(store);
  const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
  const quads: SparqlQuad[] = [];

  for (const ax of axioms) {
    if (ax.type === "ClassAssertion") {
      quads.push({
        subject: { termType: "NamedNode", value: expandClaimCurie(ax.individualIri, ctx) },
        predicate: { termType: "NamedNode", value: RDF_TYPE },
        object: { termType: "NamedNode", value: expandClaimCurie(ax.classIri, ctx) },
      });
    } else if (ax.type === "ObjectPropertyAssertion") {
      quads.push({
        subject: { termType: "NamedNode", value: expandClaimCurie(ax.subjectIri, ctx) },
        predicate: { termType: "NamedNode", value: expandClaimCurie(ax.propertyIri, ctx) },
        object: { termType: "NamedNode", value: expandClaimCurie(ax.objectIri, ctx) },
      });
    } else if (ax.type === "DataPropertyAssertion") {
      quads.push({
        subject: { termType: "NamedNode", value: expandClaimCurie(ax.subjectIri, ctx) },
        predicate: { termType: "NamedNode", value: expandClaimCurie(ax.propertyIri, ctx) },
        object: { termType: "Literal", value: ax.value },
      });
    }
  }
  return quads;
}

interface IndexedClaimQuads {
  all: SparqlQuad[];
  bySubject: Map<string, SparqlQuad[]>;
  byPredicate: Map<string, SparqlQuad[]>;
  byObject: Map<string, SparqlQuad[]>;
}

const claimQuadIndexCache = new WeakMap<ClaimStoreDocument, IndexedClaimQuads>();

function getIndexedClaimQuads(store: ClaimStoreDocument): IndexedClaimQuads {
  const cached = claimQuadIndexCache.get(store);
  if (cached) return cached;
  const all = claimStoreToSparqlQuads(store);
  const bySubject = new Map<string, SparqlQuad[]>();
  const byPredicate = new Map<string, SparqlQuad[]>();
  const byObject = new Map<string, SparqlQuad[]>();
  for (const q of all) {
    const sList = bySubject.get(q.subject.value) ?? [];
    sList.push(q);
    bySubject.set(q.subject.value, sList);
    const pList = byPredicate.get(q.predicate.value) ?? [];
    pList.push(q);
    byPredicate.set(q.predicate.value, pList);
    const oList = byObject.get(q.object.value) ?? [];
    oList.push(q);
    byObject.set(q.object.value, oList);
  }
  const idx: IndexedClaimQuads = { all, bySubject, byPredicate, byObject };
  claimQuadIndexCache.set(store, idx);
  return idx;
}

function wrapSparqlSourceWithClaims(base: SparqlTripleSource, store: ClaimStoreDocument): SparqlTripleSource {
  const idx = getIndexedClaimQuads(store);
  if (idx.all.length === 0) return base;
  return {
    match(
      subject?: Exclude<SparqlTerm, { termType: "Variable" }> | null,
      predicate?: { termType: "NamedNode"; value: string } | null,
      object?: Exclude<SparqlTerm, { termType: "Variable" }> | null,
    ): Iterable<SparqlQuad> {
      const candidates = subject
        ? (idx.bySubject.get(subject.value) ?? [])
        : object
          ? (idx.byObject.get(object.value) ?? [])
          : predicate
            ? (idx.byPredicate.get(predicate.value) ?? [])
            : idx.all;
      const matchedClaims = candidates.filter((q) => {
        if (subject && q.subject.value !== subject.value) return false;
        if (predicate && q.predicate.value !== predicate.value) return false;
        if (object && q.object.value !== object.value) return false;
        return true;
      });
      return [...base.match(subject, predicate, object), ...matchedClaims];
    },
  };
}

export function sparqlRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  router.use(defaultApiLimiter);
  const urlencodedParser = express.urlencoded({ extended: false });
  const rdfSourceCache = new SqliteRdfSourceCache(database.db, {
    maxEntries: 16,
    ttlMs: 60_000,
  });

  router.all(
    ["/", "/:name/:version/sparql", "/:scope/:name/:version/sparql"],
    (req: Request, _res: Response, next) => {
      if (req.path === "/" && !req.baseUrl.endsWith("/sparql")) {
        next("route");
        return;
      }
      req.database = req.database ?? database;
      next();
    },
    optionalAuth,
    expensiveReadLimiter,
    urlencodedParser,
    async (req: Request, res: Response): Promise<void> => {
      const scope = req.params["scope"];
      const rawName =
        req.params["name"] ??
        (typeof req.query["library"] === "string" ? req.query["library"] : undefined) ??
        (typeof req.query["name"] === "string" ? req.query["name"] : undefined) ??
        (typeof req.body?.library === "string" ? req.body.library : undefined);
      const name = typeof scope === "string" && typeof rawName === "string" ? `${scope}/${rawName}` : rawName;
      const version =
        req.params["version"] ??
        (typeof req.query["version"] === "string" ? req.query["version"] : undefined) ??
        (typeof req.body?.version === "string" ? req.body.version : undefined);

      if (typeof name !== "string" || !name.trim() || typeof version !== "string" || !version.trim()) {
        res.status(400).json({
          error:
            "Package name and version are required (provide /:name/:version/sparql, /:scope/:name/:version/sparql, or ?library=<name>&version=<version>)",
        });
        return;
      }

      if (!canUserAccessPackage(database, name, req.user, version)) {
        res.status(404).json({ error: `Package "${name}@${version}" not found` });
        return;
      }

      const MAX_SPARQL_BYTES = 64 * 1024;
      let query: string | undefined;
      if (req.method === "GET") {
        query = typeof req.query["query"] === "string" ? req.query["query"] : undefined;
      } else {
        const contentType = req.headers["content-type"] ?? "";
        if (contentType.includes("application/sparql-query")) {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          for await (const chunk of req) {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            totalBytes += buf.length;
            if (totalBytes > MAX_SPARQL_BYTES) {
              res.status(413).json({ error: "SPARQL query exceeds maximum size of 64 KB" });
              return;
            }
            chunks.push(buf);
          }
          query = Buffer.concat(chunks).toString("utf-8");
        } else {
          query = typeof req.body?.query === "string" ? req.body.query : undefined;
        }
      }

      if (!query) {
        res.status(400).json({ error: "A SPARQL query must be provided via ?query= parameter or request body" });
        return;
      }

      if (Buffer.byteLength(query, "utf8") > MAX_SPARQL_BYTES) {
        res.status(413).json({ error: "SPARQL query exceeds maximum size of 64 KB" });
        return;
      }

      const queryForm = detectSparqlQueryForm(query);
      if (queryForm === "UNKNOWN") {
        res.status(400).json({ error: "Only SELECT, ASK, CONSTRUCT, and DESCRIBE queries are supported" });
        return;
      }

      const source = rdfSourceCache.get(name, version);
      const workspaceKey = typeof req.query["workspace"] === "string" ? req.query["workspace"] : "default";
      const claimStore = loadPersistedClaimStore(workspaceKey);
      const sparqlSource = claimStore
        ? wrapSparqlSourceWithClaims(source.asSparqlSource(), claimStore)
        : source.asSparqlSource();

      try {
        const parser = await getSparqlParser();
        const result = executeSparqlQuery(parser, query, sparqlSource, {
          disallowService: true,
          maxBindings: 5000,
          maxExecutionMs: 5000,
        });

        if (result.queryType === "SELECT" || result.queryType === "ASK") {
          res.setHeader("Content-Type", "application/sparql-results+json");
          res.json(result.json);
        } else {
          const accept = req.accepts(["text/turtle", "application/n-triples"]);
          const format = accept === "application/n-triples" ? "N-Triples" : "Turtle";
          const contentType = format === "N-Triples" ? "application/n-triples" : "text/turtle";

          const writer = new Writer({ format });
          for (const q of result.quads) {
            const subj =
              q.subject.termType === "BlankNode"
                ? DataFactory.blankNode(q.subject.value)
                : DataFactory.namedNode(q.subject.value);
            const pred = DataFactory.namedNode(q.predicate.value);
            const obj =
              q.object.termType === "NamedNode"
                ? DataFactory.namedNode(q.object.value)
                : q.object.termType === "BlankNode"
                  ? DataFactory.blankNode(q.object.value)
                  : q.object.language
                    ? DataFactory.literal(q.object.value, q.object.language)
                    : q.object.datatype
                      ? DataFactory.literal(q.object.value, DataFactory.namedNode(q.object.datatype))
                      : DataFactory.literal(q.object.value);
            writer.addQuad(subj, pred, obj);
          }

          const serialized = await new Promise<string>((resolve, reject) => {
            writer.end((err, out) => (err ? reject(err) : resolve(out ?? "")));
          });

          res.setHeader("Content-Type", contentType);
          res.send(serialized);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "SPARQL query execution failed";
        const isTimeout =
          err instanceof SparqlTimeoutError ||
          (err instanceof Error && (err as { code?: unknown }).code === "SPARQL_TIMEOUT");
        res.status(isTimeout ? 408 : 400).json({ error: message });
      }
    },
  );

  const syncedClaimStores = new Map<string, ClaimStoreDocument>();
  const claimsPersistDir = path.resolve(process.cwd(), "data", "claims");
  const safeWorkspaceFile = (workspaceKey: string) =>
    path.join(claimsPersistDir, `${workspaceKey.replace(/[^a-zA-Z0-9_-]/g, "_") || "default"}.jsonld`);

  const loadPersistedClaimStore = (workspaceKey: string): ClaimStoreDocument | undefined => {
    const cached = syncedClaimStores.get(workspaceKey);
    if (cached) return cached;
    const fp = safeWorkspaceFile(workspaceKey);
    if (fs.existsSync(fp)) {
      try {
        const parsed = parseClaimStoreJsonLd(fs.readFileSync(fp, "utf-8"));
        syncedClaimStores.set(workspaceKey, parsed);
        return parsed;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  router.post(
    "/claims",
    optionalAuth,
    defaultApiLimiter,
    express.json({ limit: "2mb" }),
    (req: Request, res: Response) => {
      try {
        const workspaceKey = typeof req.query["workspace"] === "string" ? req.query["workspace"] : "default";
        const store = parseClaimStoreJsonLd(JSON.stringify(req.body));
        const axioms = projectClaimStoreToOwl2Axioms(store);
        syncedClaimStores.set(workspaceKey, store);
        try {
          fs.mkdirSync(claimsPersistDir, { recursive: true });
          fs.writeFileSync(safeWorkspaceFile(workspaceKey), serializeClaimStoreJsonLd(store), "utf-8");
        } catch {
          // Non-fatal if filesystem is read-only
        }
        const conflictCount = store.claims.filter((c) => c.verification.status === "conflict").length;
        res.status(200).json({
          workspace: workspaceKey,
          syncedClaims: store.claims.length,
          conflictCount,
          owl2AxiomCount: axioms.length,
          updatedAt: store.updatedAt,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid BFO/IOF claim store payload";
        res.status(400).json({ error: message });
      }
    },
  );

  router.get("/claims", optionalAuth, defaultApiLimiter, (req: Request, res: Response) => {
    const workspaceKey = typeof req.query["workspace"] === "string" ? req.query["workspace"] : "default";
    const store = loadPersistedClaimStore(workspaceKey);
    if (!store) {
      res.status(200).json({ workspace: workspaceKey, claims: [], owl2AxiomCount: 0 });
      return;
    }
    res.status(200).json({
      workspace: workspaceKey,
      claims: store.claims,
      owl2AxiomCount: projectClaimStoreToOwl2Axioms(store).length,
      updatedAt: store.updatedAt,
    });
  });

  return router;
}
