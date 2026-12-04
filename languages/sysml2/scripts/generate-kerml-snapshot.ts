// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Build script to generate pre-compiled KerML & SysML v2 standard library snapshot.
 * Parses stdlib/KerML.sysml, stdlib/SysML.sysml, and all normative OMG library files
 * under stdlib/omg/ using the WASM GLR parser and emits src-gen/kerml-snapshot.ts/.js.
 */

import { createWasmParser } from "@modelscript/dsl";
import type { SymbolEntry } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSysML2WorkspaceIndex } from "../src/factory.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sysmlDir = path.resolve(__dirname, "..");
const tablesPath = path.resolve(sysmlDir, "dist/parser.tables.bin");
const legacyWasmPath = path.resolve(sysmlDir, "dist/parser.wasm");
const wasmPath = fs.existsSync(tablesPath) ? tablesPath : legacyWasmPath;
const kermlPath = path.resolve(sysmlDir, "stdlib/KerML.sysml");
const omgStdlibDir = path.resolve(sysmlDir, "stdlib/omg");
const outSnapshotTs = path.resolve(sysmlDir, "src-gen/kerml-snapshot.ts");
const outSnapshotJs = path.resolve(sysmlDir, "src-gen/kerml-snapshot.js");

function collectOmgFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectOmgFiles(full));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === ".kerml" || ext === ".sysml") {
        results.push(full);
      }
    }
  }
  return results;
}

async function main() {
  console.log("[sysml2] Generating pre-compiled KerML & OMG SysML v2 standard library snapshot...");
  if (!fs.existsSync(wasmPath)) {
    throw new Error(`parser.tables.bin / parser.wasm not found at ${wasmPath}. Build the parser first.`);
  }
  if (!fs.existsSync(kermlPath)) {
    throw new Error(`KerML.sysml not found at ${kermlPath}`);
  }

  const { parser } = await createWasmParser(wasmPath);
  const workspaceIndex = createSysML2WorkspaceIndex();

  const sources: Array<{ uri: string; filePath: string }> = [
    { uri: "sysml2://stdlib/KerML.sysml", filePath: kermlPath },
  ];
  for (const omgFile of collectOmgFiles(omgStdlibDir)) {
    const rel = path.relative(omgStdlibDir, omgFile).split(path.sep).join("/");
    sources.push({ uri: `sysml2://stdlib/omg/${rel}`, filePath: omgFile });
  }

  let cleanCount = 0;
  for (const src of sources) {
    const text = fs.readFileSync(src.filePath, "utf-8");
    const tree = parser.parse(text);
    const root = tree?.rootNode as
      | (ReturnType<NonNullable<Parameters<typeof workspaceIndex.register>[1]>> & {
          hasError?: boolean | (() => boolean);
        })
      | null
      | undefined;
    const hasErr = !root || (typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError));
    if (!hasErr) cleanCount++;

    workspaceIndex.register(src.uri, () => root ?? null);
    workspaceIndex.ensureIndexed(src.uri);
  }

  const allRawEntries: SymbolEntry[] = [];
  for (const src of sources) {
    allRawEntries.push(...workspaceIndex.exportFileEntries(src.uri));
  }

  // Exclude leaf Reference entries so snapshot hydration stays < 50ms and compact
  const keptIds = new Set<number>();
  for (const entry of allRawEntries) {
    if (entry.kind !== "Reference") {
      keptIds.add(entry.id);
    }
  }

  const entries: SymbolEntry[] = [];
  const packages = new Set<string>();
  for (const entry of allRawEntries) {
    if (entry.kind === "Reference") continue;
    if (entry.kind === "Package" && entry.name && entry.name !== "<anonymous>") {
      packages.add(entry.name);
    }
    const parentId = entry.parentId != null && keptIds.has(entry.parentId) ? entry.parentId : null;
    // Strip bulky raw body text from `exports`, `fieldRanges`, and raw-text `metadata`
    // so the pre-compiled OMG snapshot stays compact and hydrates well under 50ms.
    const { fieldRanges: _fr, metadata: rawMeta, ...rest } = entry;
    let compactMeta: Record<string, unknown> = {};
    if (rawMeta && typeof rawMeta === "object") {
      for (const [mk, mv] of Object.entries(rawMeta as Record<string, unknown>)) {
        if (mv === null || mv === undefined) continue;
        if ((mk === "defKind" || mk === "usageKind") && typeof mv === "string" && mv.length > 32) continue;
        compactMeta[mk] = mv;
      }
    }
    entries.push({
      ...rest,
      parentId,
      exports: [],
      metadata: compactMeta,
    });
  }

  console.log(
    `[sysml2] Indexed ${sources.length} stdlib files (${cleanCount}/${sources.length} parse-clean), ` +
      `${entries.length} symbols (filtered from ${allRawEntries.length}), ${packages.size} unique packages`,
  );

  const jsonPayload = JSON.stringify(entries);

  // Use JSON.parse() on a serialized string so tsc never type-checks tens of thousands of literal nodes
  const tsContent = `// SPDX-License-Identifier: AGPL-3.0-or-later
// Auto-generated pre-compiled KerML & OMG SysML v2 standard library snapshot.
// DO NOT EDIT DIRECTLY. Regenerated during build.

/* eslint-disable */
import type { SymbolEntry } from "@modelscript/runtime";

export const KERML_STDLIB_URI = "sysml2://stdlib/KerML.sysml";

export const kermlStdlibEntries: SymbolEntry[] = JSON.parse(${JSON.stringify(jsonPayload)}) as SymbolEntry[];
`;

  const jsContent = `// SPDX-License-Identifier: AGPL-3.0-or-later
// Auto-generated pre-compiled KerML & OMG SysML v2 standard library snapshot.
// DO NOT EDIT DIRECTLY. Regenerated during build.

export const KERML_STDLIB_URI = "sysml2://stdlib/KerML.sysml";

export const kermlStdlibEntries = JSON.parse(${JSON.stringify(jsonPayload)});
`;

  fs.mkdirSync(path.dirname(outSnapshotTs), { recursive: true });
  fs.writeFileSync(outSnapshotTs, tsContent, "utf-8");
  fs.writeFileSync(outSnapshotJs, jsContent, "utf-8");
  console.log(
    `[sysml2] Snapshot written to -> ${outSnapshotTs} (${(Buffer.byteLength(jsonPayload, "utf8") / 1024).toFixed(1)} KB JSON)`,
  );
}

main().catch((err) => {
  console.error("[sysml2] Snapshot generation failed:", err);
  process.exit(1);
});
