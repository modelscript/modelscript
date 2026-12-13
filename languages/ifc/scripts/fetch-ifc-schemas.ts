// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fetches and caches official buildingSMART ISO 10303-11 EXPRESS (`.exp`) schemas
 * (`IFC2X3_TC1`, `IFC4_ADD2_TC1`, `IFC4X3_ADD2`) into `.cache/schemas/` and generates
 * compact TypeScript schema tables into `src-gen/` via `generate-ifc-schema.ts`.
 *
 * Usage:
 *   npx tsx languages/ifc/scripts/fetch-ifc-schemas.ts [--force] [--offline]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitTypeScriptSchemaModule, parseExpressSchema } from "../src/schema-gen/index.js";

export interface IfcSchemaSourceSpec {
  id: "ifc2x3" | "ifc4" | "ifc4x3";
  fileName: string;
  outFileName: string;
  urls: readonly string[];
}

export const IFC_SCHEMA_SOURCES: readonly IfcSchemaSourceSpec[] = [
  {
    id: "ifc2x3",
    fileName: "IFC2X3_TC1.exp",
    outFileName: "schema-ifc2x3.ts",
    urls: [
      "https://standards.buildingsmart.org/IFC/RELEASE/IFC2x3/TC1/EXPRESS/IFC2X3_TC1.exp",
      "https://raw.githubusercontent.com/buildingSMART/IFC/master/IFC2x3/TC1/EXPRESS/IFC2X3_TC1.exp",
    ],
  },
  {
    id: "ifc4",
    fileName: "IFC4_ADD2_TC1.exp",
    outFileName: "schema-ifc4.ts",
    urls: [
      "https://standards.buildingsmart.org/IFC/RELEASE/IFC4/ADD2_TC1/EXPRESS/IFC4_ADD2_TC1.exp",
      "https://raw.githubusercontent.com/buildingSMART/IFC/master/IFC4/ADD2_TC1/EXPRESS/IFC4_ADD2_TC1.exp",
    ],
  },
  {
    id: "ifc4x3",
    fileName: "IFC4X3_ADD2.exp",
    outFileName: "schema-ifc4x3.ts",
    urls: [
      "https://standards.buildingsmart.org/IFC/RELEASE/IFC4_3/ADD2/EXPRESS/IFC4X3_ADD2.exp",
      "https://raw.githubusercontent.com/buildingSMART/IFC4.3.x-development/master/schemas/IFC4X3_ADD2.exp",
    ],
  },
];

async function fetchFirstAvailable(urls: readonly string[], timeoutMs = 15_000): Promise<string | null> {
  for (const url of urls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const text = await res.text();
        if (text.includes("SCHEMA ")) return text;
      }
    } catch {
      // Try next mirror
    }
  }
  return null;
}

export async function fetchAndGenerateIfcSchemas(options?: {
  force?: boolean | undefined;
  offline?: boolean | undefined;
  cacheDir?: string | undefined;
  outDir?: string | undefined;
}): Promise<{ generated: string[]; cached: string[]; skipped: string[] }> {
  const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cacheDir = options?.cacheDir ?? resolve(pkgDir, ".cache", "schemas");
  const outDir = options?.outDir ?? resolve(pkgDir, "src-gen");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const generated: string[] = [];
  const cached: string[] = [];
  const skipped: string[] = [];

  for (const spec of IFC_SCHEMA_SOURCES) {
    const expPath = resolve(cacheDir, spec.fileName);
    const outPath = resolve(outDir, spec.outFileName);
    let expText: string | null = null;

    if (!options?.force && existsSync(expPath)) {
      expText = readFileSync(expPath, "utf8");
      cached.push(spec.id);
    } else if (!options?.offline) {
      expText = await fetchFirstAvailable(spec.urls);
      if (expText) {
        writeFileSync(expPath, expText, "utf8");
      }
    }

    if (!expText) {
      skipped.push(spec.id);
      continue;
    }

    const ast = parseExpressSchema(expText);
    const tsSource = emitTypeScriptSchemaModule(ast);
    writeFileSync(outPath, tsSource, "utf8");
    generated.push(spec.id);
  }

  return { generated, cached, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const force = process.argv.includes("--force");
  const offline = process.argv.includes("--offline");
  fetchAndGenerateIfcSchemas({ force, offline })
    .then((res) => {
      console.log(
        `IFC schema codegen: generated=[${res.generated.join(", ")}], cached=[${res.cached.join(", ")}], skipped=[${res.skipped.join(", ")}]`,
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
