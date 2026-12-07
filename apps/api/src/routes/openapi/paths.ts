// SPDX-License-Identifier: AGPL-3.0-or-later

import type express from "express";

import {
  getRegisteredOpenApiOperations,
  toJsonSchema,
  type ObjectSchema,
  type OpenApiOperationSpec,
} from "../../middleware/validate.js";
import {
  AUTH_SECURITY,
  jsonContentRef,
  jsonRequestBodyRef,
  PAGINATION_QUERY_PARAMS,
  VALID_HTTP_METHODS,
  type HttpMethod,
  type OpenApiOperation,
  type OpenApiParameter,
  type OpenApiPathItem,
} from "./schemas.js";

interface ExpressRouteLayer {
  path?: string | RegExp | ReadonlyArray<string | RegExp>;
  methods?: Record<string, boolean | undefined>;
}

interface ExpressLayerLike {
  name?: string;
  rawPath?: string | RegExp | ReadonlyArray<string | RegExp>;
  slash?: boolean;
  regexp?: RegExp & { fast_slash?: boolean };
  route?: ExpressRouteLayer;
  handle?: {
    stack?: ReadonlyArray<ExpressLayerLike>;
  };
}

interface ExpressAppWithRouter {
  router?: {
    stack?: ReadonlyArray<ExpressLayerLike>;
  };
  _router?: {
    stack?: ReadonlyArray<ExpressLayerLike>;
  };
}

/**
 * Convert an Express mount/route RegExp to a normalized path segment.
 */
function regexToPathSegment(re: RegExp): string {
  let src = re.source;
  // Strip Express-style anchors and trailing mount lookaheads
  src = src
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\(\?=\\\/\|\$\)$/, "")
    .replace(/\\\/\?$/, "");

  // Unescape escaped slashes and dots
  src = src.replace(/\\\//g, "/").replace(/\\\./g, ".");

  // Replace simple capture groups with a placeholder parameter
  src = src.replace(/\((?:\?:)?[^)]*\)/g, "{param}");

  if (!src || src === "/") {
    return "";
  }
  return src.startsWith("/") ? src : `/${src}`;
}

/**
 * Extract one or more mount prefixes from an Express 5 (or Express 4 fallback) layer.
 */
function extractLayerPrefixes(layer: ExpressLayerLike): string[] {
  if (layer.rawPath !== undefined) {
    if (layer.slash && layer.rawPath === "/") {
      return [""];
    }
    const items = Array.isArray(layer.rawPath) ? layer.rawPath : [layer.rawPath];
    return items.map((item) => {
      if (item instanceof RegExp) {
        return regexToPathSegment(item);
      }
      return item === "/" ? "" : item;
    });
  }

  if (layer.regexp) {
    if (layer.regexp.fast_slash) {
      return [""];
    }
    return [regexToPathSegment(layer.regexp)];
  }

  return [""];
}

/**
 * Extract one or more route paths from an Express `layer.route.path`.
 */
function extractRoutePaths(routePath: ExpressRouteLayer["path"]): string[] {
  if (routePath === undefined) {
    return [""];
  }
  const items = Array.isArray(routePath) ? routePath : [routePath];
  return items.map((item) => {
    if (item instanceof RegExp) {
      return regexToPathSegment(item);
    }
    return item;
  });
}

/**
 * Join a mount prefix and a route segment into a clean OpenAPI path template,
 * converting Express parameter syntax (`:id`, `*splat`, `{*splat}`, `{:id}`)
 * into OpenAPI `{param}` templates and returning extracted parameter names.
 */
function normalizeOpenApiPath(prefix: string, segment: string): { path: string; params: string[] } {
  const combined = `${prefix}/${segment}`.replace(/\/+/g, "/");
  const trimmed = combined.length > 1 && combined.endsWith("/") ? combined.slice(0, -1) : combined;
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;

  const params: string[] = [];
  const seenParams = new Set<string>();
  const recordParam = (rawName: string): string => {
    const clean = rawName.replace(/[^a-zA-Z0-9_]/g, "") || "param";
    if (!seenParams.has(clean)) {
      seenParams.add(clean);
      params.push(clean);
    }
    return `{${clean}}`;
  };

  // Express 5 optional/wildcard braces: `{*splat}`, `{:id}`, `{/:id}`
  let openApiPath = withLeadingSlash.replace(/\{\/?[*:]?([a-zA-Z0-9_]+)\}/g, (_match, name: string) =>
    recordParam(name),
  );

  // Express `:param` (with optional trailing `?` or inline regex `(...)`)
  openApiPath = openApiPath.replace(/:([a-zA-Z0-9_]+)(?:\([^)]*\))?\??/g, (_match, name: string) => recordParam(name));

  // Express `*splat` or bare `*`
  openApiPath = openApiPath.replace(/\*([a-zA-Z0-9_]*)/g, (_match, name: string) => recordParam(name || "wildcard"));

  // Preserve any pre-existing `{param}` placeholders (e.g. from RegExp conversion)
  for (const match of openApiPath.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    const name = match[1];
    if (name && !seenParams.has(name)) {
      seenParams.add(name);
      params.push(name);
    }
  }

  return { path: openApiPath, params };
}

/**
 * Infer a human-readable OpenAPI tag from a normalized path.
 */
function inferTag(openApiPath: string): string {
  const segments = openApiPath.split("/").filter((s) => s.length > 0 && !s.startsWith("{"));
  if (segments[0] === "api" && segments[1] === "v1" && segments[2]) {
    return segments[2];
  }
  if (segments[0] === "api" && segments[1]) {
    return segments[1];
  }
  return segments[0] ?? "system";
}

/**
 * Derive a deterministic, unique OpenAPI `operationId`.
 */
function buildOperationId(method: HttpMethod, openApiPath: string, usedIds: Set<string>): string {
  const parts = openApiPath
    .split("/")
    .filter((s) => s.length > 0)
    .map((segment) => {
      const cleaned = segment.startsWith("{") && segment.endsWith("}") ? `by_${segment.slice(1, -1)}` : segment;
      return cleaned.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    })
    .filter((s) => s.length > 0);

  const base = [method, ...parts].join("_") || `${method}_root`;
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }

  let suffix = 2;
  while (usedIds.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  const unique = `${base}_${suffix}`;
  usedIds.add(unique);
  return unique;
}

export const BUILTIN_OPERATION_SPECS: ReadonlyArray<{
  method: HttpMethod;
  path: string;
  spec: OpenApiOperationSpec;
}> = [
  {
    method: "post",
    path: "/api/v1/auth/login",
    spec: {
      summary: "Authenticate with email and password",
      tags: ["auth"],
      requestBody: jsonRequestBodyRef("LoginRequest", "User login credentials."),
      responses: {
        "200": {
          description: "Authentication succeeded (or 2FA challenge issued).",
          content: jsonContentRef("AuthResponse"),
        },
        "429": {
          description: "Too many failed login attempts.",
          content: jsonContentRef("ApiError"),
        },
      },
    },
  },
  {
    method: "post",
    path: "/api/v1/auth/oauth/exchange",
    spec: {
      summary: "Exchange a single-use OAuth code for a session token",
      tags: ["auth"],
      requestBody: jsonRequestBodyRef("OAuthExchangeRequest", "Single-use OAuth exchange code."),
      responses: {
        "200": {
          description: "OAuth code exchanged successfully.",
          content: jsonContentRef("AuthResponse"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/billing/wallet",
    spec: {
      summary: "Retrieve the authenticated user's compute credit wallet",
      tags: ["billing"],
      security: AUTH_SECURITY,
      responses: {
        "200": {
          description: "Current wallet balance and compute usage summary.",
          content: jsonContentRef("WalletResponse"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/billing/orgs/{orgId}/wallet",
    spec: {
      summary: "Retrieve an organization's compute credit wallet",
      tags: ["billing"],
      security: AUTH_SECURITY,
      responses: {
        "200": {
          description: "Organization wallet balance and compute usage summary.",
          content: jsonContentRef("WalletResponse"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/billing/transactions",
    spec: {
      summary: "List wallet credit ledger transactions",
      tags: ["billing"],
      security: AUTH_SECURITY,
      parameters: PAGINATION_QUERY_PARAMS,
    },
  },
  {
    method: "post",
    path: "/api/v1/billing/topup",
    spec: {
      summary: "Top up the authenticated user's compute credit wallet",
      tags: ["billing"],
      security: AUTH_SECURITY,
      requestBody: jsonRequestBodyRef("TopupRequest", "Wallet credit top-up payload."),
      responses: {
        "200": {
          description: "Updated wallet balance after top-up.",
          content: jsonContentRef("WalletResponse"),
        },
      },
    },
  },
  {
    method: "post",
    path: "/api/v1/billing/orgs/{orgId}/topup",
    spec: {
      summary: "Top up an organization's compute credit wallet",
      tags: ["billing"],
      security: AUTH_SECURITY,
      requestBody: jsonRequestBodyRef("TopupRequest", "Organization wallet credit top-up payload."),
      responses: {
        "200": {
          description: "Updated organization wallet balance after top-up.",
          content: jsonContentRef("WalletResponse"),
        },
      },
    },
  },
  {
    method: "post",
    path: "/api/v1/simulate",
    spec: {
      summary: "Enqueue a Modelica / ModelScript simulation job",
      tags: ["simulate"],
      requestBody: jsonRequestBodyRef("SimulateRequest", "Simulation job specification."),
      responses: {
        "200": {
          description: "Simulation job accepted and queued.",
          content: jsonContentRef("JobStatusResponse"),
        },
        "202": {
          description: "Simulation job accepted for asynchronous execution.",
          content: jsonContentRef("JobStatusResponse"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/simulate/{jobId}",
    spec: {
      summary: "Get the current status of a simulation job",
      tags: ["simulate"],
      responses: {
        "200": {
          description: "Simulation job status.",
          content: jsonContentRef("JobStatusResponse"),
        },
        "404": {
          description: "Job not found.",
          content: jsonContentRef("ApiError"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/spaces",
    spec: {
      summary: "List engineering spaces",
      tags: ["spaces"],
      parameters: PAGINATION_QUERY_PARAMS,
    },
  },
  {
    method: "post",
    path: "/api/v1/spaces",
    spec: {
      summary: "Create a new engineering space",
      tags: ["spaces"],
      security: AUTH_SECURITY,
      requestBody: jsonRequestBodyRef("CreateSpaceRequest", "New engineering space payload."),
    },
  },
  {
    method: "get",
    path: "/api/v1/spaces/{namespace}/{slug}/files/raw",
    spec: {
      summary: "Fetch raw file content from a Space Git vault",
      tags: ["spaces"],
      parameters: [
        {
          name: "namespace",
          in: "path",
          required: true,
          description: "Owner user or organization namespace slug.",
          schema: { type: "string" },
        },
        {
          name: "slug",
          in: "path",
          required: true,
          description: "Space slug.",
          schema: { type: "string" },
        },
        {
          name: "path",
          in: "query",
          required: true,
          description: "Repository-relative file path.",
          schema: { type: "string" },
        },
        {
          name: "ref",
          in: "query",
          required: false,
          description: "Git branch, tag, or commit ref.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Raw file content.",
          content: {
            "text/plain": {
              schema: { type: "string" },
            },
          },
        },
        "400": {
          description: "Missing file path query parameter.",
          content: jsonContentRef("ApiError"),
        },
        "403": {
          description: "Insufficient permissions to view this Space.",
          content: jsonContentRef("ApiError"),
        },
        "404": {
          description: "Space or file not found.",
          content: jsonContentRef("ApiError"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/spaces/{namespace}/{slug}/packages/{filename}",
    spec: {
      summary: "Download a generated PLM package (AASX, ProSTEP DDP, or FMU) for a Space",
      tags: ["spaces"],
      parameters: [
        {
          name: "namespace",
          in: "path",
          required: true,
          description: "Owner user or organization namespace slug.",
          schema: { type: "string" },
        },
        {
          name: "slug",
          in: "path",
          required: true,
          description: "Space slug.",
          schema: { type: "string" },
        },
        {
          name: "filename",
          in: "path",
          required: true,
          description: "Generated package archive filename.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Binary PLM package archive.",
          content: {
            "application/octet-stream": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "403": {
          description: "Insufficient permissions to view this Space.",
          content: jsonContentRef("ApiError"),
        },
        "404": {
          description: "Space or package file not found.",
          content: jsonContentRef("ApiError"),
        },
      },
    },
  },
  {
    method: "get",
    path: "/api/v1/spaces/{namespace}/{slug}/sysml2",
    spec: {
      summary: "Get Space-scoped OMG SysML v2 Project descriptor",
      tags: ["spaces", "sysml2"],
      parameters: [
        {
          name: "namespace",
          in: "path",
          required: true,
          description: "Owner user or organization namespace slug.",
          schema: { type: "string" },
        },
        {
          name: "slug",
          in: "path",
          required: true,
          description: "Space slug.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "OMG SysML v2 Project JSON-LD descriptor.",
          content: {
            "application/json": { schema: { type: "object" } },
            "application/ld+json": { schema: { type: "object" } },
          },
        },
        "401": {
          description: "Authentication required for non-public Space.",
          content: jsonContentRef("ApiError"),
        },
        "403": {
          description: "Access denied to Space.",
          content: jsonContentRef("ApiError"),
        },
        "404": {
          description: "Space not found.",
          content: jsonContentRef("ApiError"),
        },
      },
    },
  },
  {
    method: "post",
    path: "/api/v1/social/posts",
    spec: {
      summary: "Publish a social or engineering feed post",
      tags: ["social"],
      security: AUTH_SECURITY,
      requestBody: jsonRequestBodyRef("CreatePostRequest", "Post creation payload."),
    },
  },
  {
    method: "get",
    path: "/api/v1/social/timeline",
    spec: {
      summary: "Fetch the authenticated user's home timeline",
      tags: ["social"],
      security: AUTH_SECURITY,
      parameters: PAGINATION_QUERY_PARAMS,
    },
  },
  {
    method: "get",
    path: "/api/v1/social/explore",
    spec: {
      summary: "Explore public engineering posts",
      tags: ["social"],
      parameters: PAGINATION_QUERY_PARAMS,
    },
  },
];

function isObjectSchema(value: unknown): value is ObjectSchema {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "object" &&
    typeof (value as { properties?: unknown }).properties === "object" &&
    (value as { properties?: unknown }).properties !== null
  );
}

function normalizeRequestBody(requestBody: ObjectSchema | Record<string, unknown>): Record<string, unknown> {
  if (isObjectSchema(requestBody)) {
    return {
      required: true,
      content: {
        "application/json": {
          schema: toJsonSchema(requestBody),
        },
      },
    };
  }
  return requestBody;
}

function mergeParameters(
  existing: Array<OpenApiParameter | Record<string, unknown>> | undefined,
  incoming: Array<Record<string, unknown>>,
): Array<OpenApiParameter | Record<string, unknown>> {
  const merged = [...(existing ?? [])];
  const indexByKey = new Map<string, number>();

  for (let i = 0; i < merged.length; i += 1) {
    const param = merged[i] as { in?: unknown; name?: unknown };
    if (typeof param.in === "string" && typeof param.name === "string") {
      indexByKey.set(`${param.in}:${param.name}`, i);
    }
  }

  for (const param of incoming) {
    const key =
      typeof param["in"] === "string" && typeof param["name"] === "string" ? `${param["in"]}:${param["name"]}` : null;
    if (key !== null && indexByKey.has(key)) {
      merged[indexByKey.get(key)!] = param;
    } else {
      if (key !== null) {
        indexByKey.set(key, merged.length);
      }
      merged.push(param);
    }
  }

  return merged;
}

function applyOperationSpec(operation: OpenApiOperation, spec: OpenApiOperationSpec): void {
  if (spec.operationId !== undefined) {
    operation.operationId = spec.operationId;
  }
  if (spec.summary !== undefined) {
    operation.summary = spec.summary;
  }
  if (spec.description !== undefined) {
    operation.description = spec.description;
  }
  if (spec.tags !== undefined && spec.tags.length > 0) {
    operation.tags = [...spec.tags];
  }
  if (spec.security !== undefined) {
    operation.security = spec.security;
  }
  if (spec.parameters !== undefined && spec.parameters.length > 0) {
    operation.parameters = mergeParameters(operation.parameters, spec.parameters);
  }
  if (spec.requestBody !== undefined) {
    operation.requestBody = normalizeRequestBody(spec.requestBody);
  }
  if (spec.responses !== undefined) {
    const baseResponses = { ...operation.responses };
    const hasExplicit2xx = Object.keys(spec.responses).some((code) => /^2\d\d$/.test(code));
    if (hasExplicit2xx && spec.responses["200"] === undefined) {
      delete baseResponses["200"];
    }
    operation.responses = {
      ...baseResponses,
      ...spec.responses,
    };
  }
}

function createDefaultOperation(
  method: HttpMethod,
  openApiPath: string,
  params: string[],
  usedOperationIds: Set<string>,
): OpenApiOperation {
  const operation: OpenApiOperation = {
    operationId: buildOperationId(method, openApiPath, usedOperationIds),
    summary: `${method.toUpperCase()} ${openApiPath}`,
    tags: [inferTag(openApiPath)],
    responses: {
      "200": {
        description: "Successful response",
      },
      "400": {
        description: "Bad request",
        content: jsonContentRef("ApiError"),
      },
      "401": {
        description: "Unauthorized",
        content: jsonContentRef("ApiError"),
      },
    },
  };

  if (params.length > 0) {
    operation.parameters = params.map((name) => ({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
  }

  return operation;
}

/**
 * Introspects the Express router stack and merges built-in and dynamically registered
 * operation specs into sorted OpenAPI `paths` entries.
 */
export function collectOpenApiPaths(app: express.Express): Record<string, OpenApiPathItem> {
  const appWithRouter = app as unknown as ExpressAppWithRouter;
  const rootStack = appWithRouter.router?.stack ?? appWithRouter._router?.stack ?? [];

  const discoveredPaths = new Map<string, OpenApiPathItem>();
  const usedOperationIds = new Set<string>();
  const activeStacks = new Set<ReadonlyArray<ExpressLayerLike>>();

  const traverse = (stack: ReadonlyArray<ExpressLayerLike>, prefix: string): void => {
    if (activeStacks.has(stack)) {
      return;
    }
    activeStacks.add(stack);

    try {
      for (const layer of stack) {
        if (layer.route) {
          const methods = Object.entries(layer.route.methods ?? {})
            .filter(([method, enabled]) => Boolean(enabled) && VALID_HTTP_METHODS.has(method.toLowerCase()))
            .map(([method]) => method.toLowerCase() as HttpMethod);

          if (methods.length === 0) {
            continue;
          }

          const routePaths = extractRoutePaths(layer.route.path);
          for (const routePath of routePaths) {
            const { path: openApiPath, params } = normalizeOpenApiPath(prefix, routePath);
            let pathItem = discoveredPaths.get(openApiPath);
            if (!pathItem) {
              pathItem = {};
              discoveredPaths.set(openApiPath, pathItem);
            }

            for (const method of methods) {
              if (pathItem[method]) {
                continue;
              }
              pathItem[method] = createDefaultOperation(method, openApiPath, params, usedOperationIds);
            }
          }
          continue;
        }

        const subStack = layer.handle?.stack;
        if (Array.isArray(subStack)) {
          const mountPrefixes = extractLayerPrefixes(layer);
          for (const mountPrefix of mountPrefixes) {
            const nextPrefix = mountPrefix ? `${prefix}/${mountPrefix}`.replace(/\/+/g, "/") : prefix;
            traverse(subStack, nextPrefix);
          }
        }
      }
    } finally {
      activeStacks.delete(stack);
    }
  };

  traverse(rootStack, "");

  // Attach built-in operation schemas to matching discovered routes (creating entries when Express 5 router omits mount prefixes)
  for (const builtin of BUILTIN_OPERATION_SPECS) {
    let pathItem = discoveredPaths.get(builtin.path);
    if (!pathItem) {
      pathItem = {};
      discoveredPaths.set(builtin.path, pathItem);
    }
    let operation = pathItem[builtin.method];
    if (!operation) {
      const { path: openApiPath, params } = normalizeOpenApiPath("", builtin.path);
      operation = createDefaultOperation(builtin.method, openApiPath, params, usedOperationIds);
      pathItem[builtin.method] = operation;
    }
    applyOperationSpec(operation, builtin.spec);
  }

  // Merge all dynamically registered operation specs (enriching discovered routes or adding registered-only routes)
  for (const registered of getRegisteredOpenApiOperations()) {
    if (!VALID_HTTP_METHODS.has(registered.method)) {
      continue;
    }
    const method = registered.method as HttpMethod;
    const { path: openApiPath, params } = normalizeOpenApiPath("", registered.path);

    let pathItem = discoveredPaths.get(openApiPath);
    if (!pathItem) {
      pathItem = {};
      discoveredPaths.set(openApiPath, pathItem);
    }

    let operation = pathItem[method];
    if (!operation) {
      operation = createDefaultOperation(method, openApiPath, params, usedOperationIds);
      pathItem[method] = operation;
    }

    applyOperationSpec(operation, registered.spec);
  }

  const sortedPaths: Record<string, OpenApiPathItem> = {};
  for (const key of Array.from(discoveredPaths.keys()).sort()) {
    const item = discoveredPaths.get(key);
    if (item) {
      sortedPaths[key] = item;
    }
  }

  return sortedPaths;
}
