// SPDX-License-Identifier: AGPL-3.0-or-later

import { cleanroomSchemasToLibraryPayloads } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runLanguageWasmBuild } from "./build-language-wasm.js";

/**
 * @typedef {Object} CleanroomStdLibBuildOptions
 * @property {string} langName - Language identifier (e.g. "pslf", "powerworld", "simulink")
 * @property {string} packageName - Library package name (e.g. "@modelscript/pslf-std-lib")
 * @property {string} description - Human-readable description for modelscript.yaml
 * @property {string} stdLibDir - Absolute path to `languages/<lang>/assets/<lang>-std-lib`
 * @property {string} entryFile - Relative AssemblyScript entry file inside `stdLibDir` (e.g. "src/models.ts")
 * @property {string} outTsPath - Absolute path to generated zero-I/O TS bundle (e.g. `src/catalog/pslf-std-lib-data.ts`)
 * @property {string} constPrefix - Exported constant prefix (e.g. "PSLF_STD_LIB")
 * @property {string} wasmGetterName - Exported WASM getter name (e.g. "getPslfStdLibWasmBytes")
 * @property {string} [version] - Library version (default: "0.1.0")
 * @property {string} [license] - SPDX license (default: "AGPL-3.0-or-later")
 */

/**
 * @typedef {Object} CleanroomStdLibRunnerOptions
 * @property {string} langName - Language identifier (e.g. "adams", "pslf")
 * @property {string} importMetaUrl - Caller script `import.meta.url` (under `languages/<lang>/scripts/`)
 * @property {() => Parameters<typeof cleanroomSchemasToLibraryPayloads>[0]} buildSchemas - Declarative schema builder
 * @property {string | ((schemaCount: number) => string)} description - Description string or formatter receiving `schemas.length`
 * @property {string} [packageName] - Library package name (default: `@modelscript/${langName}-std-lib`)
 * @property {string} [entryFile] - Relative AssemblyScript entry file inside `stdLibDir` (default: "src/models.ts")
 * @property {string} [constPrefix] - Exported constant prefix (default: `${langName.replace(/-/g, "_").toUpperCase()}_STD_LIB`)
 * @property {string} [wasmGetterName] - Exported WASM getter name (default: `get${PascalLang}StdLibWasmBytes`)
 * @property {string} [version] - Library version (default: "0.1.0")
 * @property {string} [license] - SPDX license (default: "AGPL-3.0-or-later")
 */

/**
 * @param {string} slug
 * @returns {string}
 */
function toPascalCase(slug) {
  return slug
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/**
 * Formats generated TypeScript with the repository's Prettier config (when available)
 * and writes `outTsPath` only when the contents differ.
 *
 * @param {string} outTsPath
 * @param {string} content
 */
export async function writeFormattedTsIfChanged(outTsPath, content) {
  let finalContent = content;
  try {
    const prettierMod = await import("prettier");
    const prettier = prettierMod.default ?? prettierMod;
    const config = await prettier.resolveConfig(outTsPath);
    finalContent = await prettier.format(content, { ...(config ?? {}), filepath: outTsPath });
  } catch {
    // Prettier may not be installed in minimal/packaged environments; fall back to raw output.
  }

  fs.mkdirSync(path.dirname(outTsPath), { recursive: true });
  if (!fs.existsSync(outTsPath) || fs.readFileSync(outTsPath, "utf-8") !== finalContent) {
    fs.writeFileSync(outTsPath, finalContent, "utf-8");
  }
}

/**
 * Writes `filePath` only when the contents differ.
 *
 * @param {string} filePath
 * @param {string | Buffer} content
 */
function writeFileIfChanged(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (typeof content === "string") {
    if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf-8") !== content) {
      fs.writeFileSync(filePath, content, "utf-8");
    }
  } else {
    if (!fs.existsSync(filePath) || !fs.readFileSync(filePath).equals(content)) {
      fs.writeFileSync(filePath, content);
    }
  }
}

/**
 * Externalizes cleanroom library `symbols.json` and `diagrams.json` alongside `outTsPath`,
 * generates TypeScript `.d.json.ts` ambient declaration stubs, and mirrors the `.json` files
 * into `dist/src/catalog/` so compiled ESM output can load them at runtime.
 *
 * @param {object} params
 * @param {string} params.outTsPath - Absolute path to `<stem>-data.ts`
 * @param {string} params.symbolsPath - Absolute path to source `symbols.json`
 * @param {string} params.diagramsPath - Absolute path to source `diagrams.json`
 * @returns {Promise<{ symbolsJsonName: string; diagramsJsonName: string }>}
 */
export async function emitCleanroomCatalogJsonArtifacts({ outTsPath, symbolsPath, diagramsPath }) {
  const catalogSrcDir = path.dirname(outTsPath);
  const stem = path.basename(outTsPath).replace(/-data\.ts$/, "");
  const symbolsJsonName = `${stem}-symbols.json`;
  const diagramsJsonName = `${stem}-diagrams.json`;

  const symbolsBuf = fs.readFileSync(symbolsPath);
  const diagramsBuf = fs.readFileSync(diagramsPath);

  writeFileIfChanged(path.join(catalogSrcDir, symbolsJsonName), symbolsBuf);
  writeFileIfChanged(path.join(catalogSrcDir, diagramsJsonName), diagramsBuf);

  // Mirror JSON payloads to dist/src/catalog/ when outTsPath resides under <pkg>/src/catalog/
  if (path.basename(path.dirname(catalogSrcDir)) === "src") {
    const pkgDir = path.resolve(catalogSrcDir, "..", "..");
    const catalogDistDir = path.join(pkgDir, "dist", "src", "catalog");
    writeFileIfChanged(path.join(catalogDistDir, symbolsJsonName), symbolsBuf);
    writeFileIfChanged(path.join(catalogDistDir, diagramsJsonName), diagramsBuf);
  }

  const symbolsDts = [
    "// SPDX-License-Identifier: AGPL-3.0-or-later",
    "",
    'import type { LibrarySymbolStub } from "@modelscript/runtime";',
    "",
    "declare const symbols: LibrarySymbolStub[];",
    "export = symbols;",
    "",
  ].join("\n");

  const diagramsDts = [
    "// SPDX-License-Identifier: AGPL-3.0-or-later",
    "",
    'import type { DiagramComponentSpec } from "@modelscript/runtime";',
    "",
    "declare const diagrams: DiagramComponentSpec[];",
    "export = diagrams;",
    "",
  ].join("\n");

  await writeFormattedTsIfChanged(path.join(catalogSrcDir, `${stem}-symbols.d.json.ts`), symbolsDts);
  await writeFormattedTsIfChanged(path.join(catalogSrcDir, `${stem}-diagrams.d.json.ts`), diagramsDts);

  return { symbolsJsonName, diagramsJsonName };
}

/**
 * Builds a cleanroom standard library package (`modelscript.yaml` + `dist/symbols.json` +
 * `dist/diagrams.json` + `dist/runtime.wasm`) and emits a zero-I/O isomorphic TypeScript bundle
 * for Browsers, Web Workers, and Node.js.
 *
 * @param {CleanroomStdLibBuildOptions} options
 */
export async function buildCleanroomStdLib(options) {
  const {
    langName,
    packageName,
    description,
    stdLibDir,
    entryFile,
    outTsPath,
    constPrefix,
    wasmGetterName,
    version = "0.1.0",
    license = "AGPL-3.0-or-later",
  } = options;

  const stdLibSrc = path.join(stdLibDir, "src");
  const stdLibDist = path.join(stdLibDir, "dist");
  fs.mkdirSync(stdLibDist, { recursive: true });

  // 1. Copy generated JSON payloads from src/ to dist/
  for (const file of ["symbols.json", "diagrams.json"]) {
    const srcFile = path.join(stdLibSrc, file);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(stdLibDist, file));
    }
  }

  // 2. Ensure modelscript.yaml manifest exists and is up to date
  const manifestPath = path.join(stdLibDir, "modelscript.yaml");
  const manifestContent = [
    `name: "${packageName}"`,
    `version: "${version}"`,
    `license: "${license}"`,
    `description: "${description.replace(/"/g, '\\"')}"`,
    `library:`,
    `  category: library`,
    `  language: ${langName}`,
    `  symbols: ./dist/symbols.json`,
    `  diagrams: ./dist/diagrams.json`,
    `  runtime:`,
    `    wasm: ./dist/runtime.wasm`,
    "",
  ].join("\n");
  if (!fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, "utf-8") !== manifestContent) {
    fs.writeFileSync(manifestPath, manifestContent, "utf-8");
  }

  // 3. Compile AssemblyScript cleanroom runtime to dist/runtime.wasm
  runLanguageWasmBuild({
    langName: `${langName}-std-lib`,
    dir: stdLibDir,
    entryFile,
    outWasmFile: "dist/runtime.wasm",
  });

  // 4. Emit externalized JSON + .d.json.ts stubs + thin typed TS shim (symbols + diagrams + base64 runtime.wasm)
  const symbolsPath = path.join(stdLibDist, "symbols.json");
  const diagramsPath = path.join(stdLibDist, "diagrams.json");
  const runtimeWasmPath = path.join(stdLibDist, "runtime.wasm");
  if (!fs.existsSync(symbolsPath) || !fs.existsSync(diagramsPath) || !fs.existsSync(runtimeWasmPath)) {
    throw new Error(
      `[buildCleanroomStdLib] Missing dist artifacts in ${stdLibDist} (symbols.json, diagrams.json, runtime.wasm)`,
    );
  }

  const { symbolsJsonName, diagramsJsonName } = await emitCleanroomCatalogJsonArtifacts({
    outTsPath,
    symbolsPath,
    diagramsPath,
  });

  const pkgJsonText = JSON.stringify(
    {
      name: packageName,
      version,
      license,
      modelscript: {
        category: "library",
        language: langName,
        symbols: "./dist/symbols.json",
        diagrams: "./dist/diagrams.json",
        runtime: { wasm: "./dist/runtime.wasm" },
      },
    },
    null,
    2,
  );
  const wasmBase64 = fs.readFileSync(runtimeWasmPath).toString("base64");

  const content = [
    "// SPDX-License-Identifier: AGPL-3.0-or-later",
    `// AUTO-GENERATED by scripts/build-cleanroom-stdlib.js for @modelscript/${langName} — do not edit manually.`,
    "",
    'import { decodeBase64Wasm, type DiagramComponentSpec, type LibrarySymbolStub, type ModelscriptLibraryManifest } from "@modelscript/runtime";',
    `import rawDiagrams from "./${diagramsJsonName}" with { type: "json" };`,
    `import rawSymbols from "./${symbolsJsonName}" with { type: "json" };`,
    "",
    `export const ${constPrefix}_PKG_JSON = ${pkgJsonText} as {`,
    "  name: string;",
    "  version: string;",
    "  license: string;",
    "  modelscript: ModelscriptLibraryManifest;",
    "};",
    "",
    `export const ${constPrefix}_SYMBOLS: LibrarySymbolStub[] = rawSymbols;`,
    "",
    `export const ${constPrefix}_DIAGRAMS: DiagramComponentSpec[] = rawDiagrams;`,
    "",
    `export const ${constPrefix}_WASM_BASE64 = "${wasmBase64}";`,
    "",
    "let cachedWasmBytes: Uint8Array | undefined;",
    "",
    `/**`,
    ` * Decodes the pre-bundled \`${packageName}\` \`runtime.wasm\` binary in Node.js, Browsers, or Web Workers.`,
    ` */`,
    `export function ${wasmGetterName}(): Uint8Array {`,
    "  if (!cachedWasmBytes) {",
    `    cachedWasmBytes = decodeBase64Wasm(${constPrefix}_WASM_BASE64);`,
    "  }",
    "  return cachedWasmBytes;",
    "}",
    "",
  ].join("\n");

  await writeFormattedTsIfChanged(outTsPath, content);
}

/**
 * Materializes `symbols.json` and `diagrams.json` from declarative cleanroom schemas,
 * then builds the cleanroom standard library package (`modelscript.yaml`, `dist/runtime.wasm`,
 * and zero-I/O TypeScript catalog bundle).
 *
 * @param {CleanroomStdLibRunnerOptions} options
 */
export async function runCleanroomStdLibBuild(options) {
  const {
    langName,
    importMetaUrl,
    buildSchemas,
    description,
    packageName = `@modelscript/${langName}-std-lib`,
    entryFile = "src/models.ts",
    constPrefix = `${langName.replace(/-/g, "_").toUpperCase()}_STD_LIB`,
    wasmGetterName = `get${toPascalCase(langName)}StdLibWasmBytes`,
    version,
    license,
  } = options;

  const langDir = fileURLToPath(new URL("..", importMetaUrl));
  const stdLibDir = path.join(langDir, "assets", `${langName}-std-lib`);
  const stdLibSrc = path.join(stdLibDir, "src");
  fs.mkdirSync(stdLibSrc, { recursive: true });

  // 1. Materialize symbols.json and diagrams.json (with cleanroom SVG block icons) from declarative schemas
  const schemas = buildSchemas();
  const { symbols, diagrams } = cleanroomSchemasToLibraryPayloads(schemas);
  fs.writeFileSync(path.join(stdLibSrc, "symbols.json"), JSON.stringify(symbols, null, 2) + "\n", "utf-8");
  fs.writeFileSync(path.join(stdLibSrc, "diagrams.json"), JSON.stringify(diagrams, null, 2) + "\n", "utf-8");

  // 2. Build modelscript.yaml + AssemblyScript runtime.wasm + zero-I/O TS bundle
  await buildCleanroomStdLib({
    langName,
    packageName,
    description: typeof description === "function" ? description(schemas.length) : description,
    stdLibDir,
    entryFile,
    outTsPath: path.join(langDir, "src", "catalog", `${langName}-std-lib-data.ts`),
    constPrefix,
    wasmGetterName,
    version,
    license,
  });
}

async function runCliFromCwd() {
  const langDir = process.cwd();
  const langName = path.basename(langDir);
  const catalogDir = path.join(langDir, "src", "catalog");
  if (!fs.existsSync(catalogDir)) {
    throw new Error(`Missing src/catalog directory in ${langDir}`);
  }
  const schemaFile = fs
    .readdirSync(catalogDir)
    .filter((f) => f.endsWith("-std-schemas.ts"))
    .sort()[0];
  if (!schemaFile) {
    throw new Error(`No *-std-schemas.ts file found in ${catalogDir}`);
  }

  const schemaMod = await import(pathToFileURL(path.join(catalogDir, schemaFile)).href);
  const builderEntry = Object.entries(schemaMod).find(
    ([key, val]) => typeof val === "function" && /^build.*Schemas$/.test(key),
  );
  if (!builderEntry) {
    throw new Error(`No exported build*Schemas function found in ${path.join(catalogDir, schemaFile)}`);
  }

  let existingDescription = "";
  const yamlPath = path.join(langDir, "assets", `${langName}-std-lib`, "modelscript.yaml");
  if (fs.existsSync(yamlPath)) {
    const m = /^description:\s*(.+)$/m.exec(fs.readFileSync(yamlPath, "utf-8"));
    if (m) {
      try {
        existingDescription = String(JSON.parse(m[1].trim()));
      } catch {
        existingDescription = m[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  }

  let pkgDescription = "";
  const pkgPath = path.join(langDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      if (typeof pkg.description === "string") pkgDescription = pkg.description.trim();
    } catch {}
  }

  const fallbackPrefix = pkgDescription || `Cleanroom ${langName.toUpperCase()} standard library`;
  await runCleanroomStdLibBuild({
    langName,
    importMetaUrl: pathToFileURL(path.join(langDir, "scripts", "build-stdlib.js")).href,
    buildSchemas: builderEntry[1],
    description: (count) =>
      existingDescription || `${fallbackPrefix} (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCliFromCwd();
}

