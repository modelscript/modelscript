// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response } from "express";

export type FieldSchemaType = "string" | "number" | "boolean" | "array" | "object";

export interface FieldSchema {
  type: FieldSchemaType | ReadonlyArray<FieldSchemaType>;
  required?: boolean;
  nullable?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  enum?: ReadonlyArray<string | number | boolean>;
  description?: string;
  items?: FieldSchema;
  properties?: Record<string, FieldSchema>;
  additionalProperties?: boolean | FieldSchema;
}

export interface ObjectSchema {
  type: "object";
  properties: Record<string, FieldSchema>;
  required?: ReadonlyArray<string>;
  description?: string;
  nullable?: boolean;
  additionalProperties?: boolean | FieldSchema;
}

export interface ValidationIssue {
  field: string;
  message: string;
  expected?: string;
}

export interface OpenApiOperationSpec {
  summary?: string;
  description?: string;
  tags?: string[];
  operationId?: string;
  parameters?: Array<Record<string, unknown>>;
  requestBody?: ObjectSchema | Record<string, unknown>;
  responses?: Record<string, Record<string, unknown>>;
  security?: Array<Record<string, string[]>>;
}

export interface RegisteredOpenApiOperation {
  method: string;
  path: string;
  spec: OpenApiOperationSpec;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatExpectedType(type: FieldSchemaType | ReadonlyArray<FieldSchemaType>): string {
  return Array.isArray(type) ? type.join(" | ") : (type as FieldSchemaType);
}

function validateSingleFieldType(
  fieldPath: string,
  value: unknown,
  singleType: FieldSchemaType,
  schema: FieldSchema,
  issues: ValidationIssue[],
): void {
  switch (singleType) {
    case "string": {
      if (typeof value !== "string") {
        issues.push({ field: fieldPath, message: "must be a string", expected: "string" });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push({
          field: fieldPath,
          message: `must have length at least ${schema.minLength}`,
          expected: `string (minLength: ${schema.minLength})`,
        });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push({
          field: fieldPath,
          message: `must have length at most ${schema.maxLength}`,
          expected: `string (maxLength: ${schema.maxLength})`,
        });
      }
      break;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({ field: fieldPath, message: "must be a finite number", expected: "number" });
        return;
      }
      if (schema.min !== undefined && value < schema.min) {
        issues.push({
          field: fieldPath,
          message: `must be >= ${schema.min}`,
          expected: `number (min: ${schema.min})`,
        });
      }
      if (schema.max !== undefined && value > schema.max) {
        issues.push({
          field: fieldPath,
          message: `must be <= ${schema.max}`,
          expected: `number (max: ${schema.max})`,
        });
      }
      break;
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        issues.push({ field: fieldPath, message: "must be a boolean", expected: "boolean" });
        return;
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        issues.push({ field: fieldPath, message: "must be an array", expected: "array" });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        issues.push({
          field: fieldPath,
          message: `must contain at least ${schema.minLength} item(s)`,
          expected: `array (minItems: ${schema.minLength})`,
        });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        issues.push({
          field: fieldPath,
          message: `must contain at most ${schema.maxLength} item(s)`,
          expected: `array (maxItems: ${schema.maxLength})`,
        });
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i += 1) {
          validateFieldValue(`${fieldPath}[${i}]`, value[i], schema.items, issues);
        }
      }
      break;
    }
    case "object": {
      if (!isPlainObject(value)) {
        issues.push({ field: fieldPath, message: "must be an object", expected: "object" });
        return;
      }
      if (schema.properties) {
        const nestedIssues = validateObject(value, { type: "object", properties: schema.properties });
        for (const nested of nestedIssues) {
          issues.push({
            field: nested.field ? `${fieldPath}.${nested.field}` : fieldPath,
            message: nested.message,
            ...(nested.expected !== undefined ? { expected: nested.expected } : {}),
          });
        }
      }
      break;
    }
  }

  if (schema.enum !== undefined && !schema.enum.includes(value as string | number | boolean)) {
    const allowed = schema.enum.map((v) => JSON.stringify(v)).join(", ");
    issues.push({
      field: fieldPath,
      message: `must be one of: ${allowed}`,
      expected: `enum(${allowed})`,
    });
  }
}

function validateFieldValue(fieldPath: string, value: unknown, schema: FieldSchema, issues: ValidationIssue[]): void {
  if (!Array.isArray(schema.type)) {
    validateSingleFieldType(fieldPath, value, schema.type as FieldSchemaType, schema, issues);
    return;
  }

  const candidateTypes = schema.type as ReadonlyArray<FieldSchemaType>;
  for (const candidate of candidateTypes) {
    const probeIssues: ValidationIssue[] = [];
    validateSingleFieldType(fieldPath, value, candidate, schema, probeIssues);
    if (probeIssues.length === 0) {
      return;
    }
  }

  const allowedTypes = candidateTypes.join(" or ");
  issues.push({
    field: fieldPath,
    message: `must be of type ${allowedTypes}`,
    expected: formatExpectedType(schema.type),
  });
}

/**
 * Validate an unknown value against a typed `ObjectSchema`, returning any validation issues.
 */
export function validateObject(value: unknown, schema: ObjectSchema): ValidationIssue[] {
  const requiredFields = new Set<string>(schema.required ?? []);
  for (const [fieldName, fieldSchema] of Object.entries(schema.properties)) {
    if (fieldSchema.required) {
      requiredFields.add(fieldName);
    }
  }

  if (value === undefined && requiredFields.size === 0) {
    return [];
  }

  if (!isPlainObject(value)) {
    return [{ field: "$", message: "Request body must be a JSON object", expected: "object" }];
  }

  const issues: ValidationIssue[] = [];

  for (const fieldName of requiredFields) {
    const fieldValue = value[fieldName];
    const fieldSchema = schema.properties[fieldName];
    if (fieldValue === undefined || (fieldValue === null && !fieldSchema?.nullable)) {
      issues.push({
        field: fieldName,
        message: "is required",
        ...(fieldSchema?.type !== undefined ? { expected: formatExpectedType(fieldSchema.type) } : {}),
      });
    }
  }

  for (const [fieldName, fieldSchema] of Object.entries(schema.properties)) {
    const fieldValue = value[fieldName];
    if (fieldValue === undefined || (fieldValue === null && fieldSchema.nullable)) {
      continue;
    }
    if (fieldValue === null) {
      continue;
    }
    validateFieldValue(fieldName, fieldValue, fieldSchema, issues);
  }

  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    const addSchema = schema.additionalProperties;
    for (const [fieldName, fieldValue] of Object.entries(value)) {
      if (fieldName in schema.properties || fieldValue === undefined) {
        continue;
      }
      if (fieldValue === null && addSchema.nullable) {
        continue;
      }
      validateFieldValue(fieldName, fieldValue, addSchema, issues);
    }
  }

  return issues;
}

/**
 * Convert a `FieldSchema` or `ObjectSchema` into a JSON Schema 2020-12 / OpenAPI 3.1.0 schema object.
 */
export function toJsonSchema(schema: ObjectSchema | FieldSchema): Record<string, unknown> {
  const isNullable = "nullable" in schema && schema.nullable === true;
  const baseTypes = Array.isArray(schema.type) ? [...schema.type] : [schema.type];
  const out: Record<string, unknown> = {
    type: isNullable ? [...baseTypes, "null"] : Array.isArray(schema.type) ? baseTypes : schema.type,
  };

  if (schema.description !== undefined) {
    out["description"] = schema.description;
  }

  const hasType = (t: FieldSchemaType): boolean =>
    Array.isArray(schema.type) ? schema.type.includes(t) : schema.type === t;

  if (schema.type === "object" || hasType("object")) {
    if ("properties" in schema && schema.properties) {
      const props: Record<string, unknown> = {};
      const requiredSet = new Set<string>(
        "required" in schema && Array.isArray(schema.required) ? schema.required : [],
      );

      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (propSchema.required) {
          requiredSet.add(key);
        }
        props[key] = toJsonSchema(propSchema);
      }

      out["properties"] = props;
      if (requiredSet.size > 0) {
        out["required"] = Array.from(requiredSet);
      }
    }
    if ("additionalProperties" in schema && schema.additionalProperties !== undefined) {
      out["additionalProperties"] =
        typeof schema.additionalProperties === "boolean"
          ? schema.additionalProperties
          : toJsonSchema(schema.additionalProperties);
    }
    if (schema.type === "object") {
      return out;
    }
  }

  const field = schema as FieldSchema;
  if (hasType("string")) {
    if (field.minLength !== undefined) out["minLength"] = field.minLength;
    if (field.maxLength !== undefined) out["maxLength"] = field.maxLength;
  }
  if (hasType("number")) {
    if (field.min !== undefined) out["minimum"] = field.min;
    if (field.max !== undefined) out["maximum"] = field.max;
  }
  if (hasType("array")) {
    if (field.minLength !== undefined) out["minItems"] = field.minLength;
    if (field.maxLength !== undefined) out["maxItems"] = field.maxLength;
    if (field.items) out["items"] = toJsonSchema(field.items);
  }

  if (field.enum !== undefined) {
    out["enum"] = [...field.enum];
  }

  return out;
}

/**
 * Build a standard `{ error, details }` 400 payload from validation issues.
 */
export function formatValidationError(issues: ValidationIssue[]): {
  error: string;
  details: ValidationIssue[];
} {
  const first = issues[0]!;
  const message =
    issues.length === 1
      ? first.field === "$"
        ? first.message
        : `Validation failed: '${first.field}' ${first.message}`
      : `Validation failed (${issues.length} errors)`;
  return { error: message, details: issues };
}

/**
 * Express middleware that validates `req.body` against a typed JSON-Schema-compatible `ObjectSchema`.
 * Responds with `400 { error: "...", details: [...] }` on validation failure.
 */
export function validateBody(schema: ObjectSchema) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const issues = validateObject(req.body, schema);
    if (issues.length > 0) {
      res.status(400).json(formatValidationError(issues));
      return;
    }

    next();
  };
}

const openApiOperationRegistry = new Map<string, RegisteredOpenApiOperation>();

function normalizeOpenApiRegistryPath(rawPath: string): string {
  const collapsed = rawPath.replace(/\/+/g, "/");
  const withLeading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  const trimmed = withLeading.length > 1 && withLeading.endsWith("/") ? withLeading.slice(0, -1) : withLeading;
  return trimmed.replace(/:([a-zA-Z0-9_]+)/g, "{$1}");
}

/**
 * Register rich OpenAPI 3.1.0 operation metadata (request/response schemas, summary, tags, etc.)
 * to be merged into the generated specification by `generateOpenApiSpec(app)`.
 */
export function registerOpenApiOperation(method: string, path: string, spec: OpenApiOperationSpec): void {
  const normalizedMethod = method.trim().toLowerCase();
  const normalizedPath = normalizeOpenApiRegistryPath(path.trim());
  const key = `${normalizedMethod} ${normalizedPath}`;
  openApiOperationRegistry.set(key, {
    method: normalizedMethod,
    path: normalizedPath,
    spec,
  });
}

/**
 * Return all registered OpenAPI operation specifications.
 */
export function getRegisteredOpenApiOperations(): RegisteredOpenApiOperation[] {
  return Array.from(openApiOperationRegistry.values());
}
