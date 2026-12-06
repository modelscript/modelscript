// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CLI codegen tool: converts an ISO 10303-11 EXPRESS (`.exp`) schema file
 * into a TypeScript module exporting `GENERATED_SCHEMA_NAME`,
 * `GENERATED_IFC_ENTITIES`, `GENERATED_IFC_ENUMS`, `GENERATED_IFC_SELECTS`,
 * and `GENERATED_IFC_WHERE_RULES`.
 *
 * Usage:
 *   npx tsx languages/ifc/scripts/generate-ifc-schema.ts <input.exp> <output.ts>
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { emitTypeScriptSchemaModule, parseExpressSchema } from "../src/schema-gen/index.js";

function printUsage(): void {
  console.error("Usage: generate-ifc-schema.ts <input.exp> <output.ts>");
  console.error("");
  console.error("Arguments:");
  console.error("  <input.exp>   Path to ISO 10303-11 EXPRESS schema file (.exp)");
  console.error("  <output.ts>   Destination TypeScript module path (.ts)");
}

export function runGenerateCli(argv: string[]): number {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length < 2 || args.includes("-h") || args.includes("--help")) {
    printUsage();
    return args.includes("-h") || args.includes("--help") ? 0 : 1;
  }

  const inputPath = resolve(args[0]!);
  const outputPath = resolve(args[1]!);

  const expText = readFileSync(inputPath, "utf8");
  const ast = parseExpressSchema(expText);
  const tsSource = emitTypeScriptSchemaModule(ast);

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, tsSource, "utf8");

  const enumCount = ast.types.filter((t) => t.kind === "enumeration").length;
  const selectCount = ast.types.filter((t) => t.kind === "select").length;
  const whereOwnerCount =
    ast.types.filter((t) => t.whereRules.length > 0).length +
    ast.entities.filter((e) => e.whereRules.length > 0).length;

  console.log(
    `Generated ${outputPath} from schema ${ast.schemaName} ` +
      `(${ast.entities.length} entities, ${enumCount} enums, ${selectCount} selects, ${whereOwnerCount} WHERE rule owners).`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const code = runGenerateCli(process.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}
