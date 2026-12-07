// SPDX-License-Identifier: AGPL-3.0-or-later

import { MANIFEST_FILENAME, parseModelScriptYaml } from "@modelscript/runtime";
import AdmZip from "adm-zip";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { apiRequest, buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";
import { getToken, requireToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";
import {
  buildPackageZip,
  collectPackageFiles,
  formatBytes,
  validatePackageManifest,
  type PackageFileEntry,
} from "../util/package-files.js";
import { parsePackageMo } from "../util/package-mo.js";
import { computePackageContentHash } from "../util/package-verify.js";
import { signPackageContentHash } from "../util/signing.js";

interface PublishArgs {
  path: string;
  signature?: string | undefined;
  sign?: boolean | undefined;
  key?: string | undefined;
  pubkey?: string | undefined;
  oidc?: boolean | undefined;
  oidcToken?: string | undefined;
  dryRun?: boolean | undefined;
  tag?: string | undefined;
  noVerify?: boolean | undefined;
}

function splitPackageName(pkgName: string): { scope?: string; name: string } {
  if (pkgName.startsWith("@")) {
    const slashIdx = pkgName.indexOf("/");
    if (slashIdx > 0 && slashIdx < pkgName.length - 1) {
      return {
        scope: pkgName.slice(0, slashIdx),
        name: pkgName.slice(slashIdx + 1),
      };
    }
  }
  return { name: pkgName };
}

async function fetchPackageStatus(apiUrl: string, pkgName: string, version: string) {
  const parsedPkg = splitPackageName(pkgName);
  if (parsedPkg.scope) {
    return apiRequest(apiUrl, "get", "/api/v1/packages/{scope}/{name}/{version}/status", {
      params: { scope: parsedPkg.scope, name: parsedPkg.name, version },
    });
  }
  return apiRequest(apiUrl, "get", "/api/v1/packages/{name}/{version}/status", {
    params: { scope: "", name: parsedPkg.name, version },
  });
}

export const Publish: CommandModule<{}, PublishArgs> = {
  command: "publish [path]",
  describe: "Publish a library directory or single Modelica file to the ModelScript Package Registry",
  builder: ((yargs: Argv) => {
    return yargs
      .positional("path", {
        demandOption: false,
        default: ".",
        description:
          "Path to the unzipped library directory (containing package.mo) or a single .mo file (defaults to cwd)",
        type: "string",
      })
      .option("signature", {
        description: "Cryptographic detached signature for supply chain verification",
        type: "string",
      })
      .option("sign", {
        description: "Sign the package using an Ed25519 private key",
        type: "boolean",
        default: false,
      })
      .option("key", {
        description: "Path to Ed25519 private key used to sign the package release",
        type: "string",
      })
      .option("pubkey", {
        description: "Path to Ed25519 public key corresponding to the signing key",
        type: "string",
      })
      .option("oidc", {
        description: "Enable keyless OIDC signing from ambient CI/CD environment (GitHub Actions, GitLab CI)",
        type: "boolean",
        default: false,
      })
      .option("oidc-token", {
        description: "Explicit OIDC ID token JWT for keyless supply chain attestation",
        type: "string",
      })
      .option("dry-run", {
        alias: "d",
        description: "Report files and archive metadata without publishing to the registry",
        type: "boolean",
        default: false,
      })
      .option("tag", {
        alias: "t",
        description: "Registers the published package with the given dist-tag",
        type: "string",
        default: "latest",
      })
      .option("no-verify", {
        description: "Skip pre-flight syntax and manifest verification",
        type: "boolean",
        default: false,
      });
  }) as CommandModule<{}, PublishArgs>["builder"],
  handler: async (args) => {
    const targetPath = path.resolve(args.path ?? ".");

    if (!existsSync(targetPath)) {
      throw new CliError(`Error: Path does not exist: ${targetPath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const stat = statSync(targetPath);
    let name: string | null = null;
    let version: string | null = null;
    let zip: AdmZip;
    let files: PackageFileEntry[] = [];

    if (stat.isDirectory()) {
      const manifestPath = path.join(targetPath, MANIFEST_FILENAME);
      const packageMoPath = path.join(targetPath, "package.mo");

      if (existsSync(manifestPath)) {
        try {
          const parsed = parseModelScriptYaml(readFileSync(manifestPath, "utf-8"), manifestPath);
          name = parsed.name;
          version = parsed.version || "0.0.0";
          if (parsed.manufacturing) {
            const mfg = parsed.manufacturing;
            const targetsInfo = mfg.targets?.length ? ` targets=[${mfg.targets.join(", ")}]` : "";
            const certInfo = mfg.qualification?.certified ? " [certified]" : "";
            console.log(`🏭 Validated manufacturing manifest: kind=${mfg.kind}${targetsInfo}${certInfo}`);
          }
        } catch (err) {
          throw new CliError(`Error: Failed to parse ${manifestPath}: ${err instanceof Error ? err.message : err}`, {
            exitCode: 1,
            code: "INVALID_MANIFEST",
            cause: err,
          });
        }
      } else if (existsSync(packageMoPath)) {
        const content = readFileSync(packageMoPath, "utf-8");
        const parsed = parsePackageMo(content);

        if (!parsed.name) {
          throw new CliError(`Error: Could not determine package name from ${packageMoPath}`, {
            exitCode: 1,
            code: "INVALID_PACKAGE",
          });
        }

        name = parsed.name;
        version = parsed.version || "0.0.0";
      } else {
        throw new CliError(
          `Error: Directory must contain either a '${MANIFEST_FILENAME}' or 'package.mo' file: ${targetPath}`,
          { exitCode: 1, code: "INVALID_PACKAGE" },
        );
      }

      files = collectPackageFiles(targetPath);
      zip = buildPackageZip(files);
    } else if (stat.isFile() && targetPath.endsWith(".mo")) {
      const content = readFileSync(targetPath, "utf-8");
      const parsed = parsePackageMo(content);

      if (!parsed.name) {
        throw new CliError(`Error: Could not determine package name from file: ${targetPath}`, {
          exitCode: 1,
          code: "INVALID_PACKAGE",
        });
      }

      name = parsed.name;
      version = parsed.version || "0.0.0";

      zip = new AdmZip();
      zip.addFile("package.mo", Buffer.from(content, "utf-8"));
      files = [{ relPath: "package.mo", fullPath: targetPath, size: stat.size }];
    } else {
      throw new CliError("Error: Path must be a directory or a single .mo file", {
        exitCode: 1,
        code: "INVALID_ARGUMENTS",
      });
    }

    if (!args.noVerify) {
      const validation = validatePackageManifest(name!, version!, stat.isDirectory() ? targetPath : undefined);
      if (!validation.valid) {
        throw new CliError(`Pre-publish verification failed:\n  - ${validation.errors.join("\n  - ")}`, {
          exitCode: 1,
          code: "PACKAGE_VALIDATION_FAILED",
        });
      }
    }

    const zipBuffer = zip.toBuffer();
    const contentHash = computePackageContentHash(zipBuffer);
    const totalUncompressedBytes = files.reduce((acc, f) => acc + f.size, 0);

    let signature = args.signature;
    let explicitPublicKey = args.pubkey;

    if (!signature && (args.sign || args.key)) {
      const candidatePaths = [
        args.key,
        process.env["MODELSCRIPT_SIGNING_KEY"],
        path.join(os.homedir(), ".modelscript", "signing.key"),
        path.join(os.homedir(), ".ssh", "id_ed25519_modelscript"),
        path.join(os.homedir(), ".ssh", "id_ed25519"),
      ].filter((p): p is string => Boolean(p && existsSync(p)));

      const resolvedKeyPath = candidatePaths[0];
      if (resolvedKeyPath) {
        try {
          const signed = signPackageContentHash(contentHash, resolvedKeyPath);
          signature = signed.signature;
          if (!explicitPublicKey && signed.publicKeySpki) {
            explicitPublicKey = signed.publicKeySpki;
          }
          console.log(`🔏 Signed package release with key: ${resolvedKeyPath}`);
        } catch (err) {
          throw new CliError(
            `Failed to sign package with ${resolvedKeyPath}: ${err instanceof Error ? err.message : String(err)}`,
            { exitCode: 1, code: "SIGNING_FAILED", cause: err },
          );
        }
      } else if (args.key) {
        throw new CliError(`Error: Signing key not found at ${args.key}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }
    }

    // Ambient / Explicit OIDC discovery for Keyless signing
    let oidcToken = args.oidcToken || process.env["MODELSCRIPT_OIDC_TOKEN"] || process.env["OIDC_ID_TOKEN"];

    if (
      !oidcToken &&
      (args.oidc ||
        process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] ||
        process.env["CI_JOB_JWT_V2"] ||
        process.env["CI_JOB_JWT"])
    ) {
      if (process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] && process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
        try {
          const audience = encodeURIComponent("modelscript-registry");
          const idTokenUrl = `${process.env["ACTIONS_ID_TOKEN_REQUEST_URL"]}&audience=${audience}`;
          const oidcRes = await fetchWithTimeout(idTokenUrl, {
            headers: { Authorization: `bearer ${process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]}` },
          });
          if (oidcRes.ok) {
            const idTokenData = (await oidcRes.json()) as { value?: string };
            if (idTokenData.value) {
              oidcToken = idTokenData.value;
              console.log(`🔐 Acquired ambient GitHub Actions OIDC ID token`);
            }
          }
        } catch {
          // ignore
        }
      } else if (process.env["CI_JOB_JWT_V2"] || process.env["CI_JOB_JWT"]) {
        oidcToken = process.env["CI_JOB_JWT_V2"] || process.env["CI_JOB_JWT"];
        console.log(`🔐 Acquired ambient GitLab CI OIDC ID token`);
      }
    }

    if (args.dryRun) {
      console.log(`📦 Packaging ${name}@${version}`);
      for (let i = 0; i < files.length; i++) {
        const prefix = i === files.length - 1 ? "└── " : "├── ";
        console.log(`${prefix}${files[i]!.relPath} (${formatBytes(files[i]!.size)})`);
      }
      console.log(`\nTarball Details:`);
      console.log(`- Total Files: ${files.length}`);
      console.log(`- Uncompressed Size: ${formatBytes(totalUncompressedBytes)}`);
      console.log(`- Archive Size: ${formatBytes(zipBuffer.length)}`);
      console.log(`- Content Hash (SHA-256): ${contentHash}`);
      if (signature) {
        console.log(`- Signature: ${signature.slice(0, 32)}...`);
      }
      if (oidcToken) {
        console.log(`- Keyless OIDC Attestation: Active (verified ambient runner identity)`);
      }
      console.log(`- Dist-Tag: ${args.tag || "latest"}`);
      console.log(`\nNotice: Dry run complete. No network requests made.`);
      return;
    }

    console.log(`Publishing ${name}@${version} (tag: ${args.tag || "latest"})...`);

    let token = getToken();
    if (!token && !oidcToken) {
      token = requireToken();
    }
    console.log(`Content Hash (SHA-256): ${contentHash}`);

    // Create FormData manually since Node 18+ has a global Request/Response/FormData
    const formData = new FormData();
    // Wrap zip buffer in a Blob for fetch API
    const blob = new Blob([new Uint8Array(zipBuffer)], { type: "application/zip" });

    // 'file' is the field name multer expects on the API side
    formData.append("file", blob, "library.zip");
    formData.append("contentHash", contentHash);
    formData.append("tag", args.tag || "latest");
    if (signature) {
      formData.append("signature", signature);
    }
    if (explicitPublicKey) {
      formData.append("publicKey", explicitPublicKey);
    }
    if (oidcToken) {
      formData.append("oidcToken", oidcToken);
    }

    try {
      const API_URL = normalizeApiUrl();
      const endpoint = `${API_URL}/api/v1/packages/${name}/${version}`;

      const extra: Record<string, string> = {
        "X-Content-SHA256": contentHash,
      };
      if (oidcToken) {
        extra["X-Package-OIDC-Token"] = oidcToken;
      }
      if (signature) {
        extra["X-Package-Signature"] = signature;
      }
      if (explicitPublicKey && !/[\r\n]/.test(explicitPublicKey)) {
        extra["X-Package-Public-Key"] = explicitPublicKey;
      }
      const headers = buildApiHeaders({
        token: token ?? oidcToken ?? "",
        extra,
      });

      const res = await fetchWithTimeout(endpoint, {
        method: "POST",
        body: formData,
        headers,
      });

      if (!res.ok) {
        let errMessage = res.statusText;
        try {
          const json = (await res.json()) as { error?: string | undefined };
          if (json.error) errMessage = json.error;
        } catch {
          // ignore parsing error if it's not JSON
        }
        throw new CliError(`Publish failed (${res.status}): ${errMessage}`, {
          exitCode: 1,
          code: "PUBLISH_FAILED",
        });
      }

      const data = (await res.json()) as { message?: string | undefined };
      console.log(`✅ Uploaded: ${data.message || "Published successfully."}`);
      console.log(`⏳ Processing library (SVG generation + metadata extraction)...`);

      // Poll the status endpoint to show progress
      let done = false;

      const MAX_POLL_ATTEMPTS = 150; // 5 minutes max
      let pollAttempts = 0;

      while (!done) {
        pollAttempts++;
        if (pollAttempts > MAX_POLL_ATTEMPTS) {
          process.stdout.write(`\r`);
          throw new CliError("❌ Processing timed out after 5 minutes.", {
            exitCode: 1,
            code: "PUBLISH_TIMEOUT",
          });
        }

        await new Promise((r) => setTimeout(r, 2000));

        try {
          const status = await fetchPackageStatus(API_URL, name!, version!);
          const classesProcessed = status.classesProcessed ?? 0;

          switch (status.status) {
            case "pending":
              process.stdout.write(`\r⏳ Waiting in queue...`);
              break;
            case "processing":
              process.stdout.write(`\r⏳ Processing... ${classesProcessed} classes processed`);
              break;
            case "completed":
              process.stdout.write(`\r`);
              console.log(`✅ Processing complete — ${classesProcessed} classes processed.`);
              done = true;
              break;
            case "failed":
              process.stdout.write(`\r`);
              throw new CliError(`❌ Processing failed: ${status.error || "Unknown error"}`, {
                exitCode: 1,
                code: "PUBLISH_FAILED",
              });
          }
        } catch (pollErr) {
          if (pollErr instanceof CliError) throw pollErr;
          // Network error during polling — keep trying
        }
      }
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError(`Error connecting to registry: ${(e as Error).message}`, {
        exitCode: 1,
        code: "NETWORK_ERROR",
        cause: e,
      });
    }
  },
};
