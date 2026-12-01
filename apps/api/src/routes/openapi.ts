// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { Router } from "express";

import { collectOpenApiPaths } from "./openapi/paths.js";
import { BUILTIN_COMPONENT_SCHEMAS, OPENAPI_SECURITY_SCHEMES, type OpenApiDocument } from "./openapi/schemas.js";

export type { OpenApiDocument, OpenApiOperation, OpenApiParameter, OpenApiPathItem } from "./openapi/schemas.js";

/**
 * Dynamically introspect an Express 5 application's router stack and generate
 * an OpenAPI 3.1.0 specification document, enriched with built-in schemas
 * and any operations registered via `registerOpenApiOperation`.
 */
export function generateOpenApiSpec(app: express.Express): OpenApiDocument {
  const sortedPaths = collectOpenApiPaths(app);

  return {
    openapi: "3.1.0",
    info: {
      title: "ModelScript & ModelScript Network API",
      version: "1.0.0",
      description:
        "REST, GraphQL, SPARQL, Git Smart HTTP, ActivityPub federation, co-simulation, and engineering computation API for ModelScript and ModelScript Network.",
      license: {
        name: "AGPL-3.0-or-later",
        identifier: "AGPL-3.0-or-later",
      },
    },
    servers: [
      {
        url: "/",
        description: "Current API server root",
      },
      {
        url: "/api/v1",
        description: "API v1 base path",
      },
    ],
    components: {
      securitySchemes: OPENAPI_SECURITY_SCHEMES,
      schemas: BUILTIN_COMPONENT_SCHEMAS,
    },
    paths: sortedPaths,
  };
}

/**
 * Router serving the dynamically introspected OpenAPI 3.1.0 specification
 * at `GET /openapi.json` (mounted at `/api/v1` to serve `/api/v1/openapi.json`).
 * The generated document is cached after the first request.
 */
export function openapiRouter(app: express.Express): Router {
  const router = Router();
  let cachedSpec: OpenApiDocument | null = null;

  router.get("/openapi.json", (_req, res) => {
    if (cachedSpec === null) {
      cachedSpec = generateOpenApiSpec(app);
    }
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(cachedSpec);
  });

  return router;
}
