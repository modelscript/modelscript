// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import { ApiError, apiRequest, buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";

interface ArchiveArgs {
  action?: string | undefined;
  users?: string[] | undefined;
  all?: boolean | undefined;
  format?: string | undefined;
  concurrency?: number | undefined;
  output?: string | undefined;
  outputDir?: string | undefined;
  apiUrl?: string | undefined;
  wait?: boolean | undefined;
}

function useColor(): boolean {
  return Boolean(process.stdout.isTTY && !process.env["NO_COLOR"]);
}

const c = {
  bold: (s: string) => (useColor() ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor() ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (useColor() ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s: string) => (useColor() ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor() ? `\x1b[33m${s}\x1b[0m` : s),
  blue: (s: string) => (useColor() ? `\x1b[34m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor() ? `\x1b[36m${s}\x1b[0m` : s),
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface ArchiveJobStatus {
  id: string;
  status: string;
  format: string;
  queuePosition?: number | undefined;
  createdAt?: string | undefined;
  fileSizeBytes?: number | undefined;
  error?: string | undefined;
  concurrency?: number | undefined;
}

export const Archive: CommandModule<Record<string, unknown>, ArchiveArgs> = {
  command: "archive [action] [users..]",
  describe: "GDPR Art. 20 / CCPA data archive export with async worker queue and concurrency limits",
  builder: (yargs: Argv) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: request | status | download",
        default: "request",
      })
      .positional("users", {
        type: "string",
        array: true,
        describe: "Target usernames or IDs for batch processing",
      })
      .option("format", {
        type: "string",
        describe: "Archive payload format: zip (default) or json",
        choices: ["zip", "json"],
        default: "zip",
      })
      .option("concurrency", {
        type: "number",
        alias: "c",
        describe: "Maximum concurrent worker jobs (default: 2 or ARCHIVE_CONCURRENCY env)",
      })
      .option("output", {
        type: "string",
        alias: "o",
        describe: "Destination path or file for single-user archive",
      })
      .option("output-dir", {
        type: "string",
        describe: "Destination directory for batch archives (default: ./data/archives)",
      })
      .option("wait", {
        type: "boolean",
        describe: "Wait and stream download after queueing completes",
        default: true,
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript Hub API endpoint URL",
      }) as unknown as Argv<ArchiveArgs>;
  },
  handler: async (args: ArgumentsCamelCase<ArchiveArgs>) => {
    const action = args.action || "request";
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const token = getToken();

    if (!token) {
      throw new CliError("Authentication required: Please log in using 'msx login' or set MODELSCRIPT_API_TOKEN.", {
        exitCode: 1,
        code: "AUTH_REQUIRED",
      });
    }

    const headers = buildApiHeaders({ token, contentType: "application/json" });

    const format = (args.format || "zip").toLowerCase() === "json" ? "json" : "zip";

    if (action === "status") {
      try {
        const data = await apiRequest(apiUrl, "get", "/api/v1/users/me/export/status", { token });
        if (!data.job) {
          console.log(c.yellow("No active or recent archive job found for current user."));
          return;
        }

        console.log(c.bold("\nModelScript Archive Job Status:"));
        console.log(`  Job ID:          ${data.job.id}`);
        console.log(`  Status:          ${c.bold(data.job.status.toUpperCase())}`);
        console.log(`  Format:          ${data.job.format.toUpperCase()}`);
        console.log(`  Concurrency:     ${data.concurrency ?? 2} worker slots`);
        if (data.job.queuePosition) {
          console.log(`  Queue Position:  #${data.job.queuePosition}`);
        }
        if (data.job.createdAt) {
          console.log(`  Enqueued At:     ${data.job.createdAt}`);
        }
        if (data.job.fileSizeBytes) {
          console.log(`  Archive Size:    ${formatBytes(data.job.fileSizeBytes)}`);
        }
        if (data.job.error) {
          console.log(`  Error:           ${c.red(data.job.error)}`);
        }
        console.log("");
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          throw new CliError(`Failed to query archive status: ${err.message}`, {
            exitCode: 1,
            code: err.code ?? "API_ERROR",
            cause: err,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(`Error connecting to ${apiUrl}: ${message}`, {
          exitCode: 1,
          code: "NETWORK_ERROR",
          cause: err,
        });
      }
      return;
    }

    if (action === "download") {
      try {
        const statusData = await apiRequest(apiUrl, "get", "/api/v1/users/me/export/status", { token });
        if (!statusData.job || statusData.job.status !== "completed") {
          throw new CliError(
            `No completed archive job available to download (current status: ${statusData.job?.status ?? "none"}).`,
            { exitCode: 1, code: "ARCHIVE_NOT_READY" },
          );
        }
        const downloadUrl = `${apiUrl}/api/v1/users/me/export/download?jobId=${encodeURIComponent(statusData.job.id)}`;
        const downloadRes = await fetchWithTimeout(downloadUrl, { headers });
        if (!downloadRes.ok) {
          throw new CliError(`Failed to download archive: ${downloadRes.statusText}`, {
            exitCode: 1,
            code: "DOWNLOAD_FAILED",
          });
        }
        const buffer = Buffer.from(await downloadRes.arrayBuffer());
        const targetPath =
          args.output ||
          path.resolve(
            process.cwd(),
            args.outputDir || "./data/archives",
            `modelscript-archive-${statusData.job.id}.${statusData.job.format || format}`,
          );
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, buffer);
        console.log(
          `  ${c.green("✔")} Stored archive to: ${c.bold(targetPath)} ${c.dim(`(${formatBytes(buffer.length)})`)}\n`,
        );
      } catch (err: unknown) {
        if (err instanceof CliError) throw err;
        if (err instanceof ApiError) {
          throw new CliError(`Failed to query archive status: ${err.message}`, {
            exitCode: 1,
            code: err.code ?? "API_ERROR",
            cause: err,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new CliError(`Archive download error: ${message}`, {
          exitCode: 1,
          code: "ARCHIVE_DOWNLOAD_ERROR",
          cause: err,
        });
      }
      return;
    }

    // Default action: "request" / "export"
    console.log("");
    console.log(c.bold("┌────────────────────────────────────────────────────────────────────────┐"));
    console.log(c.bold("│            ModelScript GDPR / CCPA Data Archive Exporter               │"));
    console.log(c.bold("└────────────────────────────────────────────────────────────────────────┘"));
    console.log(`  ${c.dim("Regulation:")}   GDPR Art. 20 / CCPA § 1798.100 Data Portability`);
    console.log(`  ${c.dim("Endpoint:")}     ${apiUrl}/api/v1/users/me/export`);
    console.log(
      `  ${c.dim("Format:")}       ${c.cyan(format.toUpperCase())} ${format === "zip" ? "(with offline HTML viewer)" : "(raw JSON)"}`,
    );

    try {
      if (args.concurrency !== undefined || (args.users && args.users.length > 0)) {
        console.warn(
          c.yellow(
            "Note: POST /api/v1/users/me/export only exports the authenticated user using server-configured concurrency; --users/--concurrency flags are ignored by the API.",
          ),
        );
      }
      let enqueueData;
      try {
        enqueueData = await apiRequest(apiUrl, "post", "/api/v1/users/me/export", {
          token,
          body: { format },
        });
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          throw new CliError(`Failed to enqueue archive request: ${err.message}`, {
            exitCode: 1,
            code: err.code ?? "API_ERROR",
            cause: err,
          });
        }
        throw err;
      }

      const jobId = enqueueData.job.id;
      const concurrency = enqueueData.concurrency ?? enqueueData.job.concurrency ?? 2;

      console.log(`  ${c.dim("Job ID:")}       ${jobId}`);
      console.log(`  ${c.dim("Worker Pool:")}   ${c.green(`${concurrency} concurrent slots`)}`);
      if (enqueueData.job.queuePosition) {
        console.log(`  ${c.dim("Initial Pos:")}   #${enqueueData.job.queuePosition} in worker queue`);
      }
      console.log(c.dim("──────────────────────────────────────────────────────────────────────────\n"));

      if (!args.wait) {
        console.log(c.green(`✔ Archive job enqueued successfully (Status: ${enqueueData.job.status}).`));
        console.log(c.dim("Run 'msx archive status' to monitor progress or check web settings.\n"));
        return;
      }

      // Polling loop
      const spinnerChars = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
      let spinIdx = 0;
      let finalJob: ArchiveJobStatus | null = null;

      while (true) {
        try {
          const pollData = await apiRequest(apiUrl, "get", "/api/v1/users/me/export/status", {
            token,
            query: jobId ? { jobId } : undefined,
          });
          finalJob = pollData.job ?? null;

          if (finalJob) {
            const spin = spinnerChars[spinIdx++ % spinnerChars.length] ?? "•";
            if (finalJob.status === "queued") {
              const pos = finalJob.queuePosition ? `#${finalJob.queuePosition}` : "pending";
              if (process.stdout.isTTY) {
                process.stdout.write(
                  `\r  ${c.yellow(spin)} ${c.bold("Queued")} (Position ${pos} in worker queue • Concurrency: ${concurrency})...`,
                );
              }
            } else if (finalJob.status === "processing") {
              if (process.stdout.isTTY) {
                process.stdout.write(`\r  ${c.cyan(spin)} ${c.bold("Processing")} in background worker pool...`);
              }
            } else if (finalJob.status === "completed" || finalJob.status === "failed") {
              break;
            }
          }
        } catch (pollErr: unknown) {
          if (!(pollErr instanceof ApiError)) {
            throw pollErr;
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      if (process.stdout.isTTY) {
        process.stdout.write("\r\x1b[K");
      }

      if (!finalJob || finalJob.status === "failed") {
        throw new CliError(`Archive compilation failed: ${finalJob?.error || "Unknown server error"}`, {
          exitCode: 1,
          code: "ARCHIVE_FAILED",
        });
      }

      console.log(
        `  ${c.green("✔")} Archive compilation complete! ${c.dim(`(${formatBytes(finalJob.fileSizeBytes || 0)})`)}`,
      );

      // Download the staged archive
      const downloadUrl = `${apiUrl}/api/v1/users/me/export/download?jobId=${encodeURIComponent(jobId)}`;
      console.log(`  ${c.dim("Downloading:")}  ${downloadUrl}`);

      const downloadRes = await fetchWithTimeout(downloadUrl, { headers });
      if (!downloadRes.ok) {
        throw new CliError(`Failed to download archive: ${downloadRes.statusText}`, {
          exitCode: 1,
          code: "DOWNLOAD_FAILED",
        });
      }

      const buffer = Buffer.from(await downloadRes.arrayBuffer());
      const targetPath =
        args.output ||
        path.resolve(
          process.cwd(),
          args.outputDir || "./data/archives",
          `modelscript-archive-${finalJob.id}.${format}`,
        );

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, buffer);

      console.log(
        `  ${c.green("✔")} Stored archive to: ${c.bold(targetPath)} ${c.dim(`(${formatBytes(buffer.length)})`)}\n`,
      );

      if (format === "zip") {
        console.log(`${c.bold("To view your archive:")}`);
        console.log(`  1. Extract ${path.basename(targetPath)}`);
        console.log(`  2. Double-click "index.html" to open the interactive offline viewer.\n`);
      }
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError(`Archive export error: ${message}`, {
        exitCode: 1,
        code: "ARCHIVE_EXPORT_ERROR",
        cause: err,
      });
    }
  },
};
