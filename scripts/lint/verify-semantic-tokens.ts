// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Verifies that every language in `languages/` declares `semanticToken(...)` combinators
 * using canonical token types, builds `dist/parser.wasm`, and emits non-empty, sorted,
 * in-bounds `[start, len, typeId, mod]` semantic tokens via `facade.getSemanticTokens(...)`.
 *
 * Usage:
 *   npx tsx scripts/lint/verify-semantic-tokens.ts
 *   npx tsx scripts/lint/verify-semantic-tokens.ts --lang=cplex-lp
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CANONICAL_TOKEN_TYPES } from "../../packages/dsl/src/codegen/parser/semantic-tokens.js";

const REPO_ROOT = process.cwd();
const LANGUAGES_DIR = path.join(REPO_ROOT, "languages");
const EXAMPLES_JSON_PATH = path.join(
  REPO_ROOT,
  "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json",
);

const ALLOWED_TYPES = new Set<string>(CANONICAL_TOKEN_TYPES);
const SEMANTIC_CALL_RE = /semanticToken\(\s*["']([^"']+)["']/g;

interface GeneratedExample {
  slug: string;
  code?: string | undefined;
}

function loadGeneratedExamples(): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(EXAMPLES_JSON_PATH)) return map;
  const raw = JSON.parse(fs.readFileSync(EXAMPLES_JSON_PATH, "utf-8")) as GeneratedExample[];
  for (const ex of raw) {
    if (ex.slug && typeof ex.code === "string" && ex.code.trim().length > 0 && !map.has(ex.slug)) {
      map.set(ex.slug, ex.code);
    }
  }
  return map;
}

function findExampleSource(lang: string, generatedMap: Map<string, string>): string | null {
  const gen = generatedMap.get(lang);
  if (gen) return gen;

  const exDir = path.join(LANGUAGES_DIR, lang, "examples");
  if (fs.existsSync(exDir)) {
    const stack = [exDir];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && !entry.name.endsWith(".md") && !entry.name.endsWith(".json")) {
          const txt = fs.readFileSync(full, "utf-8");
          if (txt.trim().length > 0) return txt;
        }
      }
    }
  }

  return null;
}

function collectGrammarFiles(langDir: string): string[] {
  const srcDir = path.join(langDir, "src");
  if (!fs.existsSync(srcDir)) return [];
  const files: string[] = [];
  const stack = [srcDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
    }
  }
  return files;
}

async function main(): Promise<void> {
  const filterArg = process.argv.find((a) => a.startsWith("--lang="));
  const filterLang = filterArg ? filterArg.slice("--lang=".length).trim() : null;

  const allLangs = fs
    .readdirSync(LANGUAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(LANGUAGES_DIR, d.name, "package.json")))
    .map((d) => d.name)
    .sort();

  const targetLangs = filterLang ? allLangs.filter((l) => l === filterLang) : allLangs;
  if (targetLangs.length === 0) {
    console.error(`No matching language found for --lang=${filterLang}`);
    process.exit(1);
  }

  const generatedExamples = loadGeneratedExamples();
  const failures: Array<{ lang: string; reason: string }> = [];
  let passed = 0;

  for (const lang of targetLangs) {
    const langDir = path.join(LANGUAGES_DIR, lang);
    const tsFiles = collectGrammarFiles(langDir);

    let semCalls = 0;
    const nonCanonical: string[] = [];
    for (const file of tsFiles) {
      const src = fs.readFileSync(file, "utf-8");
      SEMANTIC_CALL_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SEMANTIC_CALL_RE.exec(src)) !== null) {
        semCalls++;
        const tokType = m[1]!;
        if (!ALLOWED_TYPES.has(tokType)) {
          nonCanonical.push(tokType);
        }
      }
    }

    if (semCalls === 0) {
      failures.push({ lang, reason: "missing semanticToken(...) combinators in src/" });
      continue;
    }
    if (nonCanonical.length > 0) {
      failures.push({
        lang,
        reason: `non-canonical semanticToken type(s): ${Array.from(new Set(nonCanonical)).join(", ")}`,
      });
      continue;
    }

    const wasmPath = path.join(langDir, "dist", "parser.wasm");
    const bindingsPath = path.join(langDir, "src-gen", "bindings.js");
    if (!fs.existsSync(wasmPath) || !fs.existsSync(bindingsPath)) {
      failures.push({ lang, reason: "missing dist/parser.wasm or src-gen/bindings.js" });
      continue;
    }

    const sample = findExampleSource(lang, generatedExamples);
    if (!sample) {
      failures.push({ lang, reason: "no example source found to verify WASM getSemanticTokens" });
      continue;
    }

    try {
      const bindingsMod = (await import(pathToFileURL(bindingsPath).href)) as {
        createWasmParserSync: (bytes: Uint8Array) => {
          facade: { getSemanticTokens(rootPtr: number, sourceCode?: string): Uint32Array };
          parser: { parse(input: string): { rootNode?: { ptr?: number } | null } | null };
        };
        semanticLegend?: { tokenTypes: string[]; tokenModifiers: string[] };
      };
      const wasmBytes = fs.readFileSync(wasmPath);
      const { facade, parser } = bindingsMod.createWasmParserSync(wasmBytes);
      const tree = parser.parse(sample);
      const rootPtr = tree?.rootNode?.ptr ?? 0;
      if (!rootPtr) {
        failures.push({ lang, reason: "WASM parser failed to produce a root CST node for sample" });
        continue;
      }

      const raw = facade.getSemanticTokens(rootPtr, sample);
      if (raw.length === 0 || raw.length % 4 !== 0) {
        failures.push({
          lang,
          reason: `facade.getSemanticTokens returned invalid length ${raw.length} on sample`,
        });
        continue;
      }

      const legendCount = bindingsMod.semanticLegend?.tokenTypes?.length ?? ALLOWED_TYPES.size;
      let prevStart = -1;
      let badTuple = false;
      for (let i = 0; i < raw.length; i += 4) {
        const start = raw[i]!;
        const len = raw[i + 1]!;
        const typeId = raw[i + 2]!;
        if (len === 0 || start + len > sample.length || start < prevStart || typeId >= legendCount) {
          failures.push({
            lang,
            reason: `invalid token tuple at index ${i}: start=${start}, len=${len}, typeId=${typeId}, srcLen=${sample.length}`,
          });
          badTuple = true;
          break;
        }
        prevStart = start;
      }
      if (badTuple) continue;

      passed++;
    } catch (err: unknown) {
      failures.push({
        lang,
        reason: `WASM verification error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  console.log(`Semantic token verification: ${passed}/${targetLangs.length} languages passed.`);
  if (failures.length > 0) {
    console.error(`\nFailed (${failures.length}):`);
    for (const f of failures) {
      console.error(`  - ${f.lang}: ${f.reason}`);
    }
    process.exit(1);
  }
}

void main();
