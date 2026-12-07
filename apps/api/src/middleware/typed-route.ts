// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, RequestHandler, Response, Router } from "express";

import {
  formatValidationError,
  registerOpenApiOperation,
  toJsonSchema,
  validateBody,
  type FieldSchema,
  type FieldSchemaType,
  type ObjectSchema,
  type OpenApiOperationSpec,
  type ValidationIssue,
} from "./validate.js";

/**
 * Compile-time structural contract compatible with `as const` field schemas.
 */
export interface TypedFieldSchema {
  readonly type: FieldSchemaType | ReadonlyArray<FieldSchemaType>;
  readonly required?: boolean;
  readonly nullable?: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly enum?: ReadonlyArray<string | number | boolean>;
  readonly description?: string;
  readonly items?: TypedFieldSchema;
  readonly properties?: Readonly<Record<string, TypedFieldSchema>>;
  readonly additionalProperties?: boolean | TypedFieldSchema;
}

/**
 * Compile-time structural contract compatible with `as const` object schemas.
 */
export interface TypedObjectSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, TypedFieldSchema>>;
  readonly required?: ReadonlyArray<string>;
  readonly description?: string;
  readonly nullable?: boolean;
  readonly additionalProperties?: boolean | TypedFieldSchema;
}

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type HasKeys<T> = keyof T extends never ? false : true;

type WithNullable<T, S> = S extends { readonly nullable: true } ? T | null : T;

type IsFieldRequired<
  K extends PropertyKey,
  Prop extends TypedFieldSchema,
  ReqList extends ReadonlyArray<string> | undefined,
> = Prop extends { readonly required: true }
  ? true
  : ReqList extends ReadonlyArray<infer R>
    ? K extends R
      ? true
      : false
    : false;

type InferObjectProps<
  Props extends Readonly<Record<string, TypedFieldSchema>>,
  ReqList extends ReadonlyArray<string> | undefined = undefined,
> = {
  [K in keyof Props as IsFieldRequired<K, Props[K], ReqList> extends true ? K : never]: InferField<Props[K]>;
} & {
  [K in keyof Props as IsFieldRequired<K, Props[K], ReqList> extends true ? never : K]?:
    InferField<Props[K]> | undefined;
};

type InferAdditionalProps<A> = A extends TypedFieldSchema ? Record<string, InferField<A>> : Record<string, unknown>;

type InferObjectInner<
  Props extends Readonly<Record<string, TypedFieldSchema>>,
  ReqList extends ReadonlyArray<string> | undefined,
  Addl,
> = HasKeys<Props> extends true ? Simplify<InferObjectProps<Props, ReqList>> : InferAdditionalProps<Addl>;

type InferSingleFieldType<T extends FieldSchemaType, S extends TypedFieldSchema> = T extends "string"
  ? string
  : T extends "number"
    ? number
    : T extends "boolean"
      ? boolean
      : T extends "array"
        ? S extends { readonly items: infer Item extends TypedFieldSchema }
          ? Array<InferField<Item>>
          : unknown[]
        : T extends "object"
          ? S extends { readonly properties: infer Props extends Readonly<Record<string, TypedFieldSchema>> }
            ? InferObjectInner<Props, undefined, S extends { readonly additionalProperties: infer A } ? A : undefined>
            : S extends { readonly additionalProperties: infer A }
              ? InferAdditionalProps<A>
              : Record<string, unknown>
          : unknown;

/**
 * Infer a static TypeScript type from an `as const` `TypedFieldSchema`.
 */
export type InferField<S extends TypedFieldSchema> = WithNullable<
  S extends { readonly enum: ReadonlyArray<infer E> }
    ? E
    : S["type"] extends ReadonlyArray<infer T extends FieldSchemaType>
      ? InferSingleFieldType<T, S>
      : S["type"] extends FieldSchemaType
        ? InferSingleFieldType<S["type"], S>
        : unknown,
  S
>;

/**
 * Infer a static TypeScript type from an `as const` `TypedObjectSchema`.
 */
export type InferObject<S extends TypedObjectSchema> = WithNullable<
  InferObjectInner<
    S["properties"],
    S extends { readonly required: ReadonlyArray<string> } ? S["required"] : undefined,
    S extends { readonly additionalProperties: infer A } ? A : undefined
  >,
  S
>;

/**
 * Infer a TypeScript type from either a `TypedObjectSchema` or `TypedFieldSchema`.
 */
export type InferSchema<S extends TypedObjectSchema | TypedFieldSchema> = S extends TypedObjectSchema
  ? InferObject<S>
  : S extends TypedFieldSchema
    ? InferField<S>
    : never;

export type TypedResponseEntry =
  | TypedObjectSchema
  | TypedFieldSchema
  | {
      readonly description: string;
      readonly schema: TypedObjectSchema | TypedFieldSchema;
    };

type ExtractResponseSchema<E extends TypedResponseEntry> = E extends {
  readonly schema: infer S extends TypedObjectSchema | TypedFieldSchema;
}
  ? InferSchema<S>
  : E extends TypedObjectSchema | TypedFieldSchema
    ? InferSchema<E>
    : never;

export type TypedMethod = "get" | "post" | "put" | "patch" | "delete";

export interface TypedRouteContext<
  TParams,
  TQuery,
  TBody,
  TResponses extends Readonly<Record<number, TypedResponseEntry>>,
> {
  req: Request;
  res: Response;
  params: TParams;
  query: TQuery;
  body: TBody;
  send<S extends keyof TResponses & number>(status: S, payload: ExtractResponseSchema<TResponses[S]>): void;
}

export interface TypedRouteConfig<
  TParamsSchema extends TypedObjectSchema | undefined = undefined,
  TQuerySchema extends TypedObjectSchema | undefined = undefined,
  TBodySchema extends TypedObjectSchema | undefined = undefined,
  TResponses extends Readonly<Record<number, TypedResponseEntry>> = Record<number, TypedObjectSchema>,
> {
  method: TypedMethod;
  /** Route path(s) relative to the Express `router` (e.g. `"/"`, `"/:id"`, `["/:name", "/:scope/:name"]`). */
  path: string | ReadonlyArray<string>;
  /** Mount prefix(es) where this router is attached (e.g. `"/api/v1/repos"`). */
  mountPath: string | ReadonlyArray<string>;
  summary: string;
  description?: string;
  tags: ReadonlyArray<string>;
  security?: Array<Record<string, string[]>>;
  operationId?: string;
  middleware?: ReadonlyArray<RequestHandler>;
  /**
   * When true, attach `validateBody(body)` before the handler. Defaults to `true` so
   * typed route body schemas are validated at runtime; set `false` only to opt out.
   */
  validateRequestBody?: boolean;
  params?: TParamsSchema;
  query?: TQuerySchema;
  body?: TBodySchema;
  bodyDescription?: string;
  responses: TResponses;
  errorResponses?: Readonly<Record<string, Record<string, unknown>>>;
}

function asMutableObjectSchema(schema: TypedObjectSchema): ObjectSchema {
  return schema as unknown as ObjectSchema;
}

function asMutableFieldSchema(schema: TypedFieldSchema | TypedObjectSchema): FieldSchema | ObjectSchema {
  return schema as unknown as FieldSchema | ObjectSchema;
}

function isWrappedResponseEntry(
  entry: TypedResponseEntry,
): entry is { readonly description: string; readonly schema: TypedObjectSchema | TypedFieldSchema } {
  return "schema" in entry && typeof entry.schema === "object" && entry.schema !== null && !("type" in entry);
}

function normalizeFullPath(mountPath: string, routePath: string): string {
  const combined = `${mountPath}/${routePath}`.replace(/\/+/g, "/");
  return combined.length > 1 && combined.endsWith("/") ? combined.slice(0, -1) : combined;
}

function buildParametersSpec(
  paramsSchema: TypedObjectSchema | undefined,
  querySchema: TypedObjectSchema | undefined,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  if (paramsSchema) {
    const requiredSet = new Set<string>(paramsSchema.required ?? []);
    for (const [name, prop] of Object.entries(paramsSchema.properties)) {
      const entry: Record<string, unknown> = {
        name,
        in: "path",
        required: prop.required ?? requiredSet.has(name) ?? true,
        schema: toJsonSchema(asMutableFieldSchema(prop)),
      };
      if (prop.description !== undefined) {
        entry["description"] = prop.description;
      }
      out.push(entry);
    }
  }

  if (querySchema) {
    const requiredSet = new Set<string>(querySchema.required ?? []);
    for (const [name, prop] of Object.entries(querySchema.properties)) {
      const entry: Record<string, unknown> = {
        name,
        in: "query",
        required: prop.required === true || requiredSet.has(name),
        schema: toJsonSchema(asMutableFieldSchema(prop)),
      };
      if (prop.description !== undefined) {
        entry["description"] = prop.description;
      }
      out.push(entry);
    }
  }

  return out;
}

interface ExtractResult<T> {
  value: T;
  issues: ValidationIssue[];
}

function validateEnumConstraint(
  field: string,
  value: string | number | boolean,
  prop: TypedFieldSchema,
  issues: ValidationIssue[],
): void {
  if (prop.enum !== undefined && !prop.enum.includes(value)) {
    const allowed = prop.enum.map((v) => JSON.stringify(v)).join(", ");
    issues.push({
      field,
      message: `must be one of: ${allowed}`,
      expected: `enum(${allowed})`,
    });
  }
}

function validateStringConstraints(
  field: string,
  value: string,
  prop: TypedFieldSchema,
  issues: ValidationIssue[],
): void {
  if (prop.minLength !== undefined && value.length < prop.minLength) {
    issues.push({
      field,
      message: `must have length at least ${prop.minLength}`,
      expected: `string (minLength: ${prop.minLength})`,
    });
  }
  if (prop.maxLength !== undefined && value.length > prop.maxLength) {
    issues.push({
      field,
      message: `must have length at most ${prop.maxLength}`,
      expected: `string (maxLength: ${prop.maxLength})`,
    });
  }
  validateEnumConstraint(field, value, prop, issues);
}

function formatPropExpected(type: FieldSchemaType | ReadonlyArray<FieldSchemaType>): string {
  return Array.isArray(type) ? type.join(" | ") : (type as FieldSchemaType);
}

function extractTypedParams<TParams>(req: Request, schema: TypedObjectSchema | undefined): ExtractResult<TParams> {
  if (!schema) {
    return { value: req.params as unknown as TParams, issues: [] };
  }
  const out: Record<string, string | undefined> = {};
  const issues: ValidationIssue[] = [];
  const requiredSet = new Set<string>(schema.required ?? []);

  for (const [name, prop] of Object.entries(schema.properties)) {
    const isRequired = prop.required === true || requiredSet.has(name);
    const expected = formatPropExpected(prop.type);
    const raw = req.params[name];
    if (typeof raw === "string") {
      if (isRequired && raw.length === 0) {
        issues.push({ field: name, message: "is required", expected });
        continue;
      }
      validateStringConstraints(name, raw, prop, issues);
      out[name] = raw;
    } else if (isRequired) {
      issues.push({ field: name, message: "is required", expected });
    }
  }
  return { value: out as unknown as TParams, issues };
}

function extractTypedQuery<TQuery>(req: Request, schema: TypedObjectSchema | undefined): ExtractResult<TQuery> {
  if (!schema) {
    return { value: req.query as unknown as TQuery, issues: [] };
  }
  const out: Record<string, unknown> = {};
  const issues: ValidationIssue[] = [];
  const requiredSet = new Set<string>(schema.required ?? []);

  for (const [name, prop] of Object.entries(schema.properties)) {
    const isRequired = prop.required === true || requiredSet.has(name);
    const expected = formatPropExpected(prop.type);
    const raw = req.query[name];
    if (raw === undefined) {
      if (isRequired) {
        issues.push({ field: name, message: "is required", expected });
      }
      continue;
    }
    const single = Array.isArray(raw) ? raw[0] : raw;
    if (typeof single !== "string") {
      issues.push({ field: name, message: `must be a ${expected}`, expected });
      continue;
    }
    if (prop.type === "number") {
      const trimmed = single.trim();
      const parsed = trimmed === "" ? NaN : Number(trimmed);
      if (!Number.isFinite(parsed)) {
        issues.push({ field: name, message: "must be a finite number", expected: "number" });
        continue;
      }
      if (prop.min !== undefined && parsed < prop.min) {
        issues.push({
          field: name,
          message: `must be >= ${prop.min}`,
          expected: `number (min: ${prop.min})`,
        });
      }
      if (prop.max !== undefined && parsed > prop.max) {
        issues.push({
          field: name,
          message: `must be <= ${prop.max}`,
          expected: `number (max: ${prop.max})`,
        });
      }
      validateEnumConstraint(name, parsed, prop, issues);
      out[name] = parsed;
    } else if (prop.type === "boolean") {
      let parsed: boolean | undefined;
      if (single === "true" || single === "1") {
        parsed = true;
      } else if (single === "false" || single === "0") {
        parsed = false;
      }
      if (parsed === undefined) {
        issues.push({
          field: name,
          message: "must be a boolean ('true', 'false', '1', or '0')",
          expected: "boolean",
        });
        continue;
      }
      validateEnumConstraint(name, parsed, prop, issues);
      out[name] = parsed;
    } else {
      if (isRequired && single.length === 0) {
        issues.push({ field: name, message: "is required", expected });
        continue;
      }
      validateStringConstraints(name, single, prop, issues);
      out[name] = single;
    }
  }
  return { value: out as unknown as TQuery, issues };
}

/**
 * Define a single-source-of-truth Express route whose request/response schemas both:
 * 1. Register rich OpenAPI 3.1.0 operation metadata for documentation and client typegen, and
 * 2. Enforce matching `params`, `query`, `body`, and `send(status, payload)` types at compile time.
 */
export function registerTypedRoute<
  TParamsSchema extends TypedObjectSchema | undefined = undefined,
  TQuerySchema extends TypedObjectSchema | undefined = undefined,
  TBodySchema extends TypedObjectSchema | undefined = undefined,
  TResponses extends Readonly<Record<number, TypedResponseEntry>> = Record<number, TypedObjectSchema>,
>(
  router: Router,
  config: TypedRouteConfig<TParamsSchema, TQuerySchema, TBodySchema, TResponses>,
  handler: (
    ctx: TypedRouteContext<
      TParamsSchema extends TypedObjectSchema ? InferObject<TParamsSchema> : Record<string, string>,
      TQuerySchema extends TypedObjectSchema ? InferObject<TQuerySchema> : Record<string, never>,
      TBodySchema extends TypedObjectSchema ? InferObject<TBodySchema> : undefined,
      TResponses
    >,
  ) => void | Promise<void>,
): void {
  const mountPaths = Array.isArray(config.mountPath) ? config.mountPath : [config.mountPath];
  const routePaths = Array.isArray(config.path) ? config.path : [config.path];
  const parameters = buildParametersSpec(config.params, config.query);

  const responsesSpec: Record<string, Record<string, unknown>> = {};
  for (const [statusCode, entry] of Object.entries(config.responses)) {
    const typedEntry = entry as TypedResponseEntry;
    const schema = isWrappedResponseEntry(typedEntry) ? typedEntry.schema : typedEntry;
    const description = isWrappedResponseEntry(typedEntry)
      ? typedEntry.description
      : (schema.description ?? `HTTP ${statusCode} response`);
    responsesSpec[statusCode] = {
      description,
      content: {
        "application/json": {
          schema: toJsonSchema(asMutableFieldSchema(schema)),
        },
      },
    };
  }
  if (config.errorResponses) {
    Object.assign(responsesSpec, config.errorResponses);
  }

  const openApiSpec: OpenApiOperationSpec = {
    summary: config.summary,
    tags: [...config.tags],
    responses: responsesSpec,
  };
  if (config.description !== undefined) {
    openApiSpec.description = config.description;
  }
  if (config.operationId !== undefined) {
    openApiSpec.operationId = config.operationId;
  }
  if (config.security !== undefined) {
    openApiSpec.security = config.security;
  }
  if (parameters.length > 0) {
    openApiSpec.parameters = parameters;
  }
  if (config.body !== undefined) {
    openApiSpec.requestBody = {
      required: true,
      ...(config.bodyDescription !== undefined ? { description: config.bodyDescription } : {}),
      content: {
        "application/json": {
          schema: toJsonSchema(asMutableObjectSchema(config.body)),
        },
      },
    };
  }

  for (const mp of mountPaths) {
    for (const rp of routePaths) {
      const fullPath = normalizeFullPath(mp, rp);
      registerOpenApiOperation(config.method, fullPath, openApiSpec);
    }
  }

  const middlewares: RequestHandler[] = [...(config.middleware ?? [])];
  if (config.validateRequestBody !== false && config.body !== undefined) {
    middlewares.push(validateBody(asMutableObjectSchema(config.body)));
  }

  const wrappedHandler: RequestHandler = async (req, res, next) => {
    try {
      const paramsResult = extractTypedParams<
        TParamsSchema extends TypedObjectSchema ? InferObject<TParamsSchema> : Record<string, string>
      >(req, config.params);
      const queryResult = extractTypedQuery<
        TQuerySchema extends TypedObjectSchema ? InferObject<TQuerySchema> : Record<string, never>
      >(req, config.query);
      const issues = [...paramsResult.issues, ...queryResult.issues];
      if (issues.length > 0) {
        res.status(400).json(formatValidationError(issues));
        return;
      }

      const ctx: TypedRouteContext<
        TParamsSchema extends TypedObjectSchema ? InferObject<TParamsSchema> : Record<string, string>,
        TQuerySchema extends TypedObjectSchema ? InferObject<TQuerySchema> : Record<string, never>,
        TBodySchema extends TypedObjectSchema ? InferObject<TBodySchema> : undefined,
        TResponses
      > = {
        req,
        res,
        params: paramsResult.value,
        query: queryResult.value,
        body: req.body as TBodySchema extends TypedObjectSchema ? InferObject<TBodySchema> : undefined,
        send(status, payload) {
          res.status(status).json(payload);
        },
      };
      await handler(ctx);
    } catch (err) {
      next(err);
    }
  };

  const expressPath: string | string[] = Array.isArray(config.path) ? [...config.path] : (config.path as string);
  router[config.method](expressPath, ...middlewares, wrappedHandler);
}
