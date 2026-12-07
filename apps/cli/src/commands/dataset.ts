// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiFetchJson, buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";

type DatasetAction = "list" | "preview" | "pull";
type ExportFormat = "jsonl" | "webdataset" | "columnar" | "manifest" | "lockfile";

interface DatasetArgs {
  action?: string | undefined;
  target?: string | undefined;
  phase?: string | undefined;
  domains?: string | string[] | undefined;
  licenses?: string | string[] | undefined;
  excludeModels?: string | string[] | undefined;
  format?: string | undefined;
  split?: string | undefined;
  out?: string | undefined;
  registry?: string | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

interface CorpusReleaseSummary {
  id: string;
  packageName: string;
  version: string;
  phase: string;
  rowCount: number;
  tokenCount: number;
  createdAt: string;
  artifactManifest?: Record<string, unknown>;
}

interface CorpusPreviewResponse {
  rowCount: number;
  tokenCount: number;
  variantCount: number;
  excludedModelCount: number;
  domains: string[];
  licenseSummary: Record<string, number>;
  decontamReport: {
    checkedEvalCount: number;
    candidateCount: number;
    quarantinedCount: number;
    quarantinedIds: string[];
    contaminationRate: number;
    ngramSize: number;
  };
  sampleRows: Array<Record<string, unknown>>;
}

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function parseCsvList(raw: string | string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const parts = (Array.isArray(raw) ? raw : [raw])
    .flatMap((entry) => entry.split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function sanitizeSafeName(releaseIdOrPkg: string): string {
  const cleaned = releaseIdOrPkg
    .trim()
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "dataset";
}

function defaultArtifactFilename(format: ExportFormat, split?: string): string {
  const suffix = split ? `.${split}` : "";
  switch (format) {
    case "webdataset":
      return `dataset${suffix}.tar`;
    case "columnar":
      return `dataset${suffix}.columnar.json`;
    case "manifest":
      return "manifest.json";
    case "lockfile":
      return "corpus.lock";
    case "jsonl":
    default:
      return `dataset${suffix}.jsonl`;
  }
}

function extractFilenameFromDisposition(headerVal: string | null): string | null {
  if (!headerVal) return null;
  const quoted = /filename="([^"]+)"/i.exec(headerVal);
  if (quoted?.[1]) {
    return path.basename(quoted[1]);
  }
  const bare = /filename=([^;\s]+)/i.exec(headerVal);
  if (bare?.[1]) {
    return path.basename(bare[1]);
  }
  return null;
}

function verifySha256(bytes: Buffer, expectedHeader: string | null, label: string): string {
  if (!expectedHeader || !expectedHeader.trim()) {
    throw new Error(`Missing X-Corpus-Sha256 header for ${label} export.`);
  }
  const expected = expectedHeader.trim().toLowerCase();
  const actual = crypto.createHash("sha256").update(bytes).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 verification failed for ${label}: expected ${expected}, got ${actual}.`);
  }
  return actual;
}

async function fetchVerifiedExport(
  apiUrl: string,
  releaseIdOrPkg: string,
  format: ExportFormat,
  split?: string,
): Promise<{ bytes: Buffer; sha256: string; filename: string; contentType: string }> {
  const baseUrl = normalizeApiUrl(apiUrl);
  const encodedId = encodeURIComponent(releaseIdOrPkg);
  const query = new URLSearchParams({ format });
  if (split) {
    query.set("split", split);
  }
  const url = `${baseUrl}/api/v1/corpus/releases/${encodedId}/export?${query.toString()}`;

  const res = await fetchWithTimeout(url, {
    method: "GET",
    headers: buildApiHeaders({
      extra: {
        Accept: format === "webdataset" ? "application/x-tar, application/octet-stream" : "*/*",
      },
    }),
  });

  const bytes = Buffer.from(await res.arrayBuffer());
  if (!res.ok) {
    let errMsg = res.statusText || `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      if (typeof parsed["error"] === "string") errMsg = parsed["error"];
      if (typeof parsed["code"] === "string") code = parsed["code"];
    } catch {
      const text = bytes.toString("utf8").trim();
      if (text) errMsg = text;
    }
    throw new ApiError(errMsg, res.status, code);
  }

  const sha256 = verifySha256(bytes, res.headers.get("x-corpus-sha256"), `${releaseIdOrPkg} (${format})`);
  const filename =
    extractFilenameFromDisposition(res.headers.get("content-disposition")) ?? defaultArtifactFilename(format, split);
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";

  return { bytes, sha256, filename, contentType };
}

export const DatasetCommand: CommandModule<Record<string, unknown>, DatasetArgs> = {
  command: "dataset <action> [target]",
  describe: "List, preview, and pull verified AI training corpus releases",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: list | preview | pull",
        choices: ["list", "preview", "pull"] as const,
      })
      .positional("target", {
        type: "string",
        describe: "Release ID or package[@version] (for pull)",
      })
      .option("phase", {
        type: "string",
        describe: "Corpus phase: pretrain | sft | dpo | rlvr-train | rlvr-eval",
      })
      .option("domains", {
        type: "string",
        describe: "Comma-separated domain filter (for preview)",
      })
      .option("licenses", {
        type: "string",
        describe: "Comma-separated allowed license filter (for preview)",
      })
      .option("exclude-models", {
        type: "string",
        describe: "Comma-separated source model IDs to exclude (for preview)",
      })
      .option("format", {
        type: "string",
        describe: "Export format for pull: jsonl | webdataset | columnar | manifest | lockfile",
        choices: ["jsonl", "webdataset", "columnar", "manifest", "lockfile"] as const,
        default: "jsonl",
      })
      .option("split", {
        type: "string",
        describe: "Corpus split for pull: canonical | variants | dpo",
        choices: ["canonical", "variants", "dpo"] as const,
      })
      .option("out", {
        type: "string",
        describe: "Output directory for pulled dataset artifacts (default: ./datasets/<safeName>)",
      })
      .option("registry", {
        type: "string",
        alias: ["r"],
        describe: "ModelScript registry / API server URL",
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript API server URL",
      })
      .option("json", {
        type: "boolean",
        describe: "Output result as JSON",
        default: false,
      });
  },
  handler: async (args: ArgumentsCamelCase<DatasetArgs>) => {
    const action = (args.action ?? "").toLowerCase() as DatasetAction;
    const apiUrl = normalizeApiUrl(args.registry || args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "list") {
        const query = new URLSearchParams();
        if (args.phase?.trim()) {
          query.set("phase", args.phase.trim());
        }
        const qs = query.toString();
        const endpoint = qs ? `/api/v1/corpus/releases?${qs}` : "/api/v1/corpus/releases";
        const data = await apiFetchJson<{ releases: CorpusReleaseSummary[] }>(apiUrl, endpoint);
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const releases = data.releases ?? [];
        if (releases.length === 0) {
          console.log("No corpus releases found.");
          return;
        }
        console.log(`\nCorpus Releases (${releases.length}):\n`);
        console.log(
          "ID".padEnd(28) +
            "PACKAGE".padEnd(32) +
            "VERSION".padEnd(10) +
            "PHASE".padEnd(12) +
            "ROWS".padEnd(8) +
            "TOKENS",
        );
        console.log("-".repeat(98));
        for (const rel of releases) {
          const id = rel.id.slice(0, 26).padEnd(28);
          const pkg = rel.packageName.slice(0, 30).padEnd(32);
          const ver = rel.version.slice(0, 8).padEnd(10);
          const phase = rel.phase.slice(0, 10).padEnd(12);
          const rows = String(rel.rowCount).padEnd(8);
          console.log(`${id}${pkg}${ver}${phase}${rows}${rel.tokenCount}`);
        }
        console.log("");
        return;
      }

      if (action === "preview") {
        const phase = args.phase?.trim();
        if (!phase) {
          console.error(
            "Error: --phase is required for 'dataset preview' (pretrain | sft | dpo | rlvr-train | rlvr-eval).",
          );
          process.exitCode = 1;
          return;
        }
        const domains = parseCsvList(args.domains);
        const allowedLicenses = parseCsvList(args.licenses);
        const excludeSourceModels = parseCsvList(args.excludeModels);

        const body: Record<string, unknown> = { phase };
        if (domains) body["domains"] = domains;
        if (allowedLicenses) body["allowedLicenses"] = allowedLicenses;
        if (excludeSourceModels) body["excludeSourceModels"] = excludeSourceModels;

        const data = await apiFetchJson<CorpusPreviewResponse>(apiUrl, "/api/v1/corpus/mixture/preview", {
          method: "POST",
          body: JSON.stringify(body),
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(`\nCorpus Mixture Preview (${phase}):`);
        console.log(`  Rows:            ${data.rowCount}`);
        console.log(`  Tokens:          ${data.tokenCount}`);
        console.log(`  Variants:        ${data.variantCount}`);
        console.log(`  Excluded Models: ${data.excludedModelCount}`);
        console.log(`  Domains:         ${data.domains.join(", ") || "(none)"}`);
        console.log(
          `  Licenses:        ${
            Object.entries(data.licenseSummary)
              .map(([k, v]) => `${k}=${v}`)
              .join(", ") || "(none)"
          }`,
        );
        console.log(
          `  Decontam:        checked=${data.decontamReport.checkedEvalCount}, quarantined=${data.decontamReport.quarantinedCount}`,
        );
        console.log("");
        return;
      }

      if (action === "pull") {
        const target = args.target?.trim();
        if (!target) {
          console.error("Error: Missing <releaseIdOrPkg> target for 'dataset pull'.");
          process.exitCode = 1;
          return;
        }

        const format = (args.format?.trim() || "jsonl") as ExportFormat;
        const split = args.split?.trim() || undefined;

        const artifact = await fetchVerifiedExport(apiUrl, target, format, split);
        const lockfile = await fetchVerifiedExport(apiUrl, target, "lockfile");

        const safeName = sanitizeSafeName(target);
        const outDir = path.resolve(args.out?.trim() || path.join(".", "datasets", safeName));
        fs.mkdirSync(outDir, { recursive: true });

        const artifactName = format === "lockfile" ? "corpus.lock" : artifact.filename;
        const artifactPath = path.join(outDir, artifactName);
        const lockfilePath = path.join(outDir, "corpus.lock");

        fs.writeFileSync(artifactPath, artifact.bytes);
        if (artifactPath !== lockfilePath) {
          fs.writeFileSync(lockfilePath, lockfile.bytes);
        }

        if (asJson) {
          console.log(
            JSON.stringify(
              {
                release: target,
                format,
                ...(split ? { split } : {}),
                outDir,
                artifactPath,
                artifactSha256: artifact.sha256,
                artifactBytes: artifact.bytes.length,
                lockfilePath,
                lockfileSha256: lockfile.sha256,
              },
              null,
              2,
            ),
          );
          return;
        }

        console.log(`\nPulled dataset '${target}' -> ${outDir}`);
        console.log(`  Artifact: ${artifactPath} (${artifact.bytes.length} bytes, sha256=${artifact.sha256})`);
        console.log(`  Lockfile: ${lockfilePath} (sha256=${lockfile.sha256})\n`);
        return;
      }

      console.error(`Error: Unknown dataset action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err) {
      handleCommandError(err);
    }
  },
};
