// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { OpenApiDocument, OpenApiOperation } from "../src/routes/openapi/schemas.js";

process.env["NODE_ENV"] = process.env["NODE_ENV"] ?? "test";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../../..");
const CANONICAL_OUTPUT_PATH = path.resolve(REPO_ROOT, "packages/api-types/src/index.d.ts");
const DEFAULT_SHIM_PATHS = [
  path.resolve(REPO_ROOT, "apps/cli/src/generated/api-types.d.ts"),
  path.resolve(REPO_ROOT, "apps/web/src/generated/api-types.d.ts"),
] as const;

const SHIM_SOURCE = [
  "// SPDX-License-Identifier: AGPL-3.0-or-later",
  "// AUTO-GENERATED SHIM — DO NOT EDIT MANUALLY.",
  "// Canonical OpenAPI client types live in @modelscript/api-types.",
  "// Regenerate via: pnpm run generate:api-types",
  'export * from "@modelscript/api-types";',
  "",
].join("\n");

interface JsonSchemaNode {
  $ref?: string;
  type?: string | ReadonlyArray<string>;
  enum?: ReadonlyArray<string | number | boolean | null>;
  items?: JsonSchemaNode | boolean;
  properties?: Record<string, JsonSchemaNode>;
  required?: ReadonlyArray<string>;
  additionalProperties?: boolean | JsonSchemaNode;
  allOf?: ReadonlyArray<JsonSchemaNode>;
  oneOf?: ReadonlyArray<JsonSchemaNode>;
  anyOf?: ReadonlyArray<JsonSchemaNode>;
  nullable?: boolean;
}

function isSafeIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function formatPropertyKey(name: string): string {
  return isSafeIdentifier(name) ? name : JSON.stringify(name);
}

function wrapParensIfNeeded(tsType: string): string {
  return tsType.includes("|") || tsType.includes("&") ? `(${tsType})` : tsType;
}

function renderPrimitiveTypes(typeNames: ReadonlyArray<string>): string[] {
  const mapped: string[] = [];
  for (const t of typeNames) {
    if (t === "string") mapped.push("string");
    else if (t === "number" || t === "integer") mapped.push("number");
    else if (t === "boolean") mapped.push("boolean");
    else if (t === "null") mapped.push("null");
    else if (t === "array") mapped.push("unknown[]");
    else if (t === "object") mapped.push("Record<string, unknown>");
  }
  return Array.from(new Set(mapped));
}

function renderJsonSchemaToTs(
  rawSchema: unknown,
  componentSchemas: Readonly<Record<string, Record<string, unknown>>>,
  indentLevel: number,
  seenRefs: Set<string>,
): string {
  if (!rawSchema || typeof rawSchema !== "object") {
    return "unknown";
  }
  const schema = rawSchema as JsonSchemaNode;

  if (typeof schema.$ref === "string") {
    const match = schema.$ref.match(/^#\/components\/schemas\/([A-Za-z0-9_.-]+)$/);
    const refName = match?.[1];
    if (refName && refName in componentSchemas) {
      return `ApiSchemas[${JSON.stringify(refName)}]`;
    }
    return "unknown";
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const parts = schema.allOf.map((part) =>
      wrapParensIfNeeded(renderJsonSchemaToTs(part, componentSchemas, indentLevel, seenRefs)),
    );
    return parts.join(" & ");
  }

  const unionBranches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(unionBranches) && unionBranches.length > 0) {
    const parts = unionBranches.map((part) => renderJsonSchemaToTs(part, componentSchemas, indentLevel, seenRefs));
    return Array.from(new Set(parts)).join(" | ");
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  const rawTypes = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === "string"
      ? [schema.type]
      : schema.properties
        ? ["object"]
        : schema.items
          ? ["array"]
          : [];

  const isNullable = schema.nullable === true || rawTypes.includes("null");
  const nonNullTypes = rawTypes.filter((t) => t !== "null");

  const indent = "  ".repeat(indentLevel);
  const childIndent = "  ".repeat(indentLevel + 1);

  let baseTs: string;

  if (nonNullTypes.length === 1 && nonNullTypes[0] === "object") {
    const props = schema.properties ?? {};
    const propKeys = Object.keys(props);
    const requiredSet = new Set<string>(schema.required ?? []);

    if (propKeys.length > 0) {
      const lines = propKeys.map((key) => {
        const propSchema = props[key];
        const isRequired = requiredSet.has(key);
        const tsPropType = renderJsonSchemaToTs(propSchema, componentSchemas, indentLevel + 1, seenRefs);
        if (isRequired) {
          return `${childIndent}${formatPropertyKey(key)}: ${tsPropType};`;
        }
        return `${childIndent}${formatPropertyKey(key)}?: ${tsPropType} | undefined;`;
      });
      baseTs = `{\n${lines.join("\n")}\n${indent}}`;
    } else if (schema.additionalProperties === false) {
      baseTs = "Record<string, never>";
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      const valType = renderJsonSchemaToTs(schema.additionalProperties, componentSchemas, indentLevel, seenRefs);
      baseTs = `Record<string, ${valType}>`;
    } else {
      baseTs = "Record<string, unknown>";
    }
  } else if (nonNullTypes.length === 1 && nonNullTypes[0] === "array") {
    if (schema.items && typeof schema.items === "object") {
      const itemType = renderJsonSchemaToTs(schema.items, componentSchemas, indentLevel, seenRefs);
      baseTs = `Array<${itemType}>`;
    } else {
      baseTs = "unknown[]";
    }
  } else if (nonNullTypes.length > 0) {
    const rendered = renderPrimitiveTypes(nonNullTypes);
    baseTs = rendered.length > 0 ? rendered.join(" | ") : "unknown";
  } else {
    baseTs = "unknown";
  }

  if (isNullable) {
    if (baseTs === "unknown" || baseTs === "null") {
      return baseTs;
    }
    if (baseTs.startsWith("{") && baseTs.endsWith("}")) {
      return `${baseTs} | null`;
    }
    if (baseTs.startsWith("Array<")) {
      return `${baseTs} | null`;
    }
    if (baseTs.endsWith(" | null")) {
      return baseTs;
    }
    return `${baseTs} | null`;
  }

  return baseTs;
}

function getParamFieldType(
  param: Record<string, unknown>,
  componentSchemas: Readonly<Record<string, Record<string, unknown>>>,
): string {
  return renderJsonSchemaToTs(param["schema"] ?? { type: "string" }, componentSchemas, 4, new Set());
}

function renderOperationBlock(
  method: string,
  op: OpenApiOperation,
  componentSchemas: Readonly<Record<string, Record<string, unknown>>>,
): string {
  const lines: string[] = [];
  lines.push(`    ${formatPropertyKey(method)}: {`);

  const params = Array.isArray(op.parameters) ? (op.parameters as Array<Record<string, unknown>>) : [];
  const pathParams = params.filter((p) => p["in"] === "path" && typeof p["name"] === "string");
  const queryParams = params.filter((p) => p["in"] === "query" && typeof p["name"] === "string");

  if (pathParams.length > 0) {
    lines.push("      params: {");
    for (const p of pathParams) {
      const name = String(p["name"]);
      const tsType = getParamFieldType(p, componentSchemas);
      lines.push(`        ${formatPropertyKey(name)}: ${tsType};`);
    }
    lines.push("      };");
  }

  if (queryParams.length > 0) {
    lines.push("      query: {");
    for (const p of queryParams) {
      const name = String(p["name"]);
      const isRequired = p["required"] === true;
      const tsType = getParamFieldType(p, componentSchemas);
      if (isRequired) {
        lines.push(`        ${formatPropertyKey(name)}: ${tsType};`);
      } else {
        lines.push(`        ${formatPropertyKey(name)}?: ${tsType} | undefined;`);
      }
    }
    lines.push("      };");
  }

  const reqBody = op.requestBody as
    | {
        required?: boolean;
        content?: Record<string, { schema?: unknown }>;
      }
    | undefined;
  const reqBodySchema = reqBody?.content?.["application/json"]?.schema;
  if (reqBodySchema !== undefined) {
    const tsBody = renderJsonSchemaToTs(reqBodySchema, componentSchemas, 3, new Set());
    if (reqBody?.required === false) {
      lines.push(`      body?: ${tsBody} | undefined;`);
    } else {
      lines.push(`      body: ${tsBody};`);
    }
  }

  lines.push("      responses: {");
  const responseEntries = Object.entries(op.responses ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [statusCode, rawResp] of responseEntries) {
    const resp = rawResp as { content?: Record<string, { schema?: unknown }> } | undefined;
    const respSchema = resp?.content?.["application/json"]?.schema;
    const statusKey = /^\d+$/.test(statusCode) ? statusCode : JSON.stringify(statusCode);
    if (respSchema !== undefined) {
      const tsResp = renderJsonSchemaToTs(respSchema, componentSchemas, 4, new Set());
      lines.push(`        ${statusKey}: ${tsResp};`);
    } else if (statusCode === "204") {
      lines.push(`        ${statusKey}: void;`);
    } else {
      lines.push(`        ${statusKey}: unknown;`);
    }
  }
  lines.push("      };");

  lines.push("    };");
  return lines.join("\n");
}

function generateApiTypesSource(spec: OpenApiDocument): string {
  const componentSchemas = spec.components?.schemas ?? {};
  const parts: string[] = [];

  parts.push("// SPDX-License-Identifier: AGPL-3.0-or-later");
  parts.push("// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.");
  parts.push("// Regenerate via: pnpm run generate:api-types");
  parts.push("");
  parts.push("export interface ApiSchemas {");

  for (const schemaName of Object.keys(componentSchemas).sort()) {
    const tsType = renderJsonSchemaToTs(componentSchemas[schemaName], componentSchemas, 1, new Set([schemaName]));
    parts.push(`  ${formatPropertyKey(schemaName)}: ${tsType};`);
  }

  parts.push("}");
  parts.push("");
  parts.push("export interface ApiPaths {");

  for (const apiPath of Object.keys(spec.paths).sort()) {
    const pathItem = spec.paths[apiPath];
    if (!pathItem) continue;
    const methods = Object.keys(pathItem).sort();
    if (methods.length === 0) continue;

    parts.push(`  ${JSON.stringify(apiPath)}: {`);
    for (const method of methods) {
      const op = pathItem[method as keyof typeof pathItem];
      if (!op) continue;
      parts.push(renderOperationBlock(method, op, componentSchemas));
    }
    parts.push("  };");
  }

  parts.push("}");
  parts.push("");

  return parts.join("\n");
}

function parseArgs(argv: string[]): { check: boolean; customOutPath?: string | undefined } {
  let check = false;
  let customOutPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check") {
      check = true;
    } else if (arg === "--out" && argv[i + 1]) {
      customOutPath = path.resolve(process.cwd(), argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith("--out=")) {
      customOutPath = path.resolve(process.cwd(), arg.slice("--out=".length));
    }
  }
  return { check, customOutPath };
}

async function main(): Promise<void> {
  const [{ createApp }, { LibraryDatabase }, { generateOpenApiSpec }] = await Promise.all([
    import("../src/app.js"),
    import("../src/database.js"),
    import("../src/routes/openapi.js"),
  ]);
  const { check, customOutPath } = parseArgs(process.argv.slice(2));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-openapi-typegen-"));
  const db = new LibraryDatabase(tmpDir);

  let generated: string;
  try {
    const app = createApp({ database: db });
    const spec = generateOpenApiSpec(app);
    generated = generateApiTypesSource(spec);
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const targets: Array<{ path: string; expected: string }> = customOutPath
    ? [{ path: customOutPath, expected: generated }]
    : [
        { path: CANONICAL_OUTPUT_PATH, expected: generated },
        ...DEFAULT_SHIM_PATHS.map((shimPath) => ({ path: shimPath, expected: SHIM_SOURCE })),
      ];

  if (check) {
    for (const target of targets) {
      if (!fs.existsSync(target.path)) {
        console.error(`Generated API types file missing: ${path.relative(REPO_ROOT, target.path)}`);
        console.error("Run 'pnpm run generate:api-types' to regenerate.");
        process.exit(1);
      }
      const existing = fs.readFileSync(target.path, "utf8");
      if (existing !== target.expected) {
        console.error(`Generated API types drift detected in ${path.relative(REPO_ROOT, target.path)}.`);
        console.error("Run 'pnpm run generate:api-types' to update it.");
        process.exit(1);
      }
      console.log(`OpenAPI client types are up to date (${path.relative(REPO_ROOT, target.path)}).`);
    }
    process.exit(0);
  }

  for (const target of targets) {
    fs.mkdirSync(path.dirname(target.path), { recursive: true });
    fs.writeFileSync(target.path, target.expected, "utf8");
    console.log(`Generated OpenAPI client types -> ${path.relative(REPO_ROOT, target.path)}`);
  }
  process.exit(0);
}

void main();
