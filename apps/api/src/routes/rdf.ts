// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import { DataFactory, Writer } from "n3";

import type { LibraryDatabase } from "../database.js";
import { canUserAccessPackage, optionalAuth } from "../middleware/auth-middleware.js";

const { namedNode, literal } = DataFactory;

/**
 * Determine whether a string looks like a URI (named node) or a literal.
 */
function isUri(value: string): boolean {
  return value.startsWith("urn:") || value.startsWith("http://") || value.startsWith("https://");
}

export function rdfRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/libraries/:name/:version/rdf
   *
   * Serialize the entire library metadata as RDF.
   * Supports content negotiation via Accept header:
   *   - text/turtle (default)
   *   - application/n-triples
   */
  router.get(
    ["/:name/:version/rdf", "/:scope/:name/:version/rdf"],
    (req: Request, _res: Response, next) => {
      req.database = req.database ?? database;
      next();
    },
    optionalAuth,
    (req: Request, res: Response): void => {
      const scope = req.params["scope"];
      const rawName = req.params["name"];
      const name = typeof scope === "string" && typeof rawName === "string" ? `${scope}/${rawName}` : rawName;
      const version = req.params["version"];

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!canUserAccessPackage(database, name, req.user, version)) {
        res.status(404).json({ error: `No metadata found for ${name}@${version}` });
        return;
      }

      const triples = database.getLibraryTriples(name, version);
      if (triples.length === 0) {
        res.status(404).json({ error: `No metadata found for ${name}@${version}` });
        return;
      }

      // Choose format based on Accept header (supports Turtle, N-Triples, TriG, JSON-LD)
      const accept = req.accepts(["text/turtle", "application/n-triples", "application/trig", "application/ld+json"]);

      if (accept === "application/ld+json") {
        const graphNodes = new Map<string, Record<string, unknown>>();
        for (const triple of triples) {
          let node = graphNodes.get(triple.s);
          if (!node) {
            node = { "@id": triple.s };
            graphNodes.set(triple.s, node);
          }
          const val = isUri(triple.o) ? { "@id": triple.o } : triple.o;
          const existing = node[triple.p];
          if (Array.isArray(existing)) {
            existing.push(val);
          } else if (existing !== undefined) {
            node[triple.p] = [existing, val];
          } else {
            node[triple.p] = [val];
          }
        }
        res.setHeader("Content-Type", "application/ld+json");
        res.json({
          "@context": {
            modelica: "https://modelica.org/ontology#",
            bfo: "http://purl.obolibrary.org/obo/BFO_",
            iof: "https://spec.industrialontologies.org/ontology/core/Core/",
            lib: `urn:modelica:${name}:${version}:`,
          },
          "@id": `urn:modelscript:pkg:${name}:${version}`,
          "@graph": Array.from(graphNodes.values()),
        });
        return;
      }

      const format =
        accept === "application/n-triples" ? "N-Triples" : accept === "application/trig" ? "TriG" : "Turtle";
      const contentType =
        format === "N-Triples" ? "application/n-triples" : format === "TriG" ? "application/trig" : "text/turtle";
      const graphNode = format === "TriG" ? namedNode(`urn:modelscript:pkg:${name}:${version}`) : undefined;

      const writer = new Writer({
        format,
        prefixes: {
          modelica: "https://modelica.org/ontology#",
          bfo: "http://purl.obolibrary.org/obo/BFO_",
          iof: "https://spec.industrialontologies.org/ontology/core/Core/",
          lib: `urn:modelica:${name}:${version}:`,
        },
      });

      for (const triple of triples) {
        const subject = namedNode(triple.s);
        const predicate = namedNode(triple.p);
        const object = isUri(triple.o) ? namedNode(triple.o) : literal(triple.o);
        writer.addQuad(subject, predicate, object, graphNode);
      }

      writer.end((error, result) => {
        if (error) {
          res.status(500).json({ error: "Failed to serialize RDF" });
          return;
        }
        res.setHeader("Content-Type", contentType);
        res.send(result);
      });
    },
  );

  return router;
}
