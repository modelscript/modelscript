// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stages in-repo registry-format starter datasets (`dataset-pretrain`,
 * `dataset-posttrain`, and `training-recipe`) from `packages/examples/slm-datasets/`
 * into `docs/public/assets/slm-datasets/index.json` (or `docs/.vitepress/dist/...`
 * when `--dist` is passed) so the landing page can run standalone browser Pretrain,
 * Verified SFT, and RLVR GRPO demos without requiring a backend or registry publish.
 */

import fs from "node:fs";
import path from "node:path";
import {
  ensureTinyEngineeringShard,
  TINY_CHAT_SHARD_FILENAME,
  TINY_CHAT_VOCAB_FILENAME,
} from "./build-tiny-engineering-shard.js";

const docsRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(docsRoot, "../..");
const datasetsRoot = path.join(repoRoot, "packages", "examples", "slm-datasets");
const args = new Set(process.argv.slice(2));
const stageToDist = args.has("--dist");

const outDir = stageToDist
  ? path.join(docsRoot, "docs", ".vitepress", "dist", "assets", "slm-datasets")
  : path.join(docsRoot, "docs", "public", "assets", "slm-datasets");

interface CorpusRow {
  id: string;
  model?: string;
  gates?: number;
  text: string;
}

interface QaRow {
  id: string;
  question: string;
  answer: string;
  dialect: string;
  compilerVerified: boolean;
  upvotes: number;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
}

function readJsonl<T>(filePath: string): T[] {
  return fs
    .readFileSync(filePath, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

export async function stageSlmDatasets(): Promise<string> {
  const pretrainPackages = ["tiny-engineering-chat", "corpus-modelica-nano", "corpus-spice-nano"].map((dir) => {
    const pkgDir = path.join(datasetsRoot, dir);
    const pkgJson = readJson<Record<string, unknown>>(path.join(pkgDir, "package.json"));
    const rows = readJsonl<CorpusRow>(path.join(pkgDir, "corpus.jsonl"));
    return {
      name: String(pkgJson.name),
      version: String(pkgJson.version ?? "0.1.0"),
      description: String(pkgJson.description ?? ""),
      license: String(pkgJson.license ?? "CC-BY-4.0"),
      manifest: pkgJson.modelscript ?? {},
      corpusTexts: rows.map((r) => r.text),
      records: rows,
    };
  });

  const sftPkgDir = path.join(datasetsRoot, "sft-modelica-qa-nano");
  const sftPkgJson = readJson<Record<string, unknown>>(path.join(sftPkgDir, "package.json"));
  const sftRows = readJsonl<QaRow>(path.join(sftPkgDir, "qa.jsonl"));

  const recipePkgDir = path.join(datasetsRoot, "recipe-modelica-nano-rlvr");
  const recipePkgJson = readJson<Record<string, unknown>>(path.join(recipePkgDir, "package.json"));
  const recipe = readJson<Record<string, unknown>>(path.join(recipePkgDir, "recipe.json"));

  const shardMeta = await ensureTinyEngineeringShard(outDir);

  const bundle = {
    generatedAt: new Date().toISOString(),
    source: "in-repo-starter-packages",
    pretrainDatasets: pretrainPackages,
    pretokenizedShard: {
      id: shardMeta.id,
      vocabFile: TINY_CHAT_VOCAB_FILENAME,
      shardFile: TINY_CHAT_SHARD_FILENAME,
      vocabSize: shardMeta.vocabSize,
      tokenCount: shardMeta.tokenCount,
      dialogueCount: shardMeta.dialogueCount,
      byteLength: shardMeta.byteLength,
    },
    sftPacks: [
      {
        name: String(sftPkgJson.name),
        version: String(sftPkgJson.version ?? "0.1.0"),
        description: String(sftPkgJson.description ?? ""),
        license: String(sftPkgJson.license ?? "CC-BY-4.0"),
        manifest: sftPkgJson.modelscript ?? {},
        qaExamples: sftRows,
      },
    ],
    recipes: [
      {
        name: String(recipePkgJson.name),
        version: String(recipePkgJson.version ?? "0.1.0"),
        description: String(recipePkgJson.description ?? ""),
        manifest: recipePkgJson.modelscript ?? {},
        recipe,
      },
    ],
  };

  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "index.json");
  const serialized = JSON.stringify(bundle, null, 2);
  if (!fs.existsSync(outFile) || fs.readFileSync(outFile, "utf-8") !== serialized) {
    fs.writeFileSync(outFile, serialized, "utf-8");
  }
  return outFile;
}

const isDirect =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isDirect) {
  stageSlmDatasets()
    .then((outFile) => {
      console.log(`[stage-slm-datasets] Staged starter datasets to ${path.relative(repoRoot, outFile)}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
