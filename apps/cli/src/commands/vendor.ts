// SPDX-License-Identifier: AGPL-3.0-or-later

import { isRemoteDependency, MANIFEST_FILENAME, parseModelScriptYaml } from "@modelscript/runtime";
import AdmZip from "adm-zip";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { DependencySolver, type PackageVersionProvider } from "../solver/solver.js";
import { apiRequest, buildApiHeaders, fetchWithTimeout, normalizeApiUrl } from "../util/api-client.js";
import { getToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";
import { computeBufferIntegrity, readLockfile } from "../util/lockfile.js";
import { parsePackageUses } from "../util/package-mo.js";
import { defaultPackageStore } from "../util/store.js";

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

async function fetchPackageMetadata(apiUrl: string, pkgName: string, token: string) {
  const parsed = splitPackageName(pkgName);
  if (parsed.scope) {
    return apiRequest(apiUrl, "get", "/api/v1/packages/{scope}/{name}", {
      params: { scope: parsed.scope, name: parsed.name },
      token,
    });
  }
  return apiRequest(apiUrl, "get", "/api/v1/packages/{name}", {
    params: { scope: "", name: parsed.name },
    token,
  });
}

async function fetchPackageVersionMetadata(apiUrl: string, pkgName: string, version: string, token: string) {
  const parsed = splitPackageName(pkgName);
  if (parsed.scope) {
    return apiRequest(apiUrl, "get", "/api/v1/packages/{scope}/{name}/{version}", {
      params: { scope: parsed.scope, name: parsed.name, version },
      token,
    });
  }
  return apiRequest(apiUrl, "get", "/api/v1/packages/{name}/{version}", {
    params: { scope: "", name: parsed.name, version },
    token,
  });
}

export interface VendorArgs {
  path?: string | undefined;
  out?: string | undefined;
  cache?: boolean | undefined;
  json?: boolean | undefined;
}

export interface VendorManifest {
  version: "1.0.0";
  generatedAt: string;
  sourceWorkspace: string;
  packages: Record<
    string,
    {
      version: string;
      integrity: string;
      directory: string;
      archive?: string | undefined;
      dependencies?: Record<string, string> | undefined;
    }
  >;
}

export const Vendor: CommandModule<{}, VendorArgs> = {
  command: "vendor [path]",
  describe: "Vendor all workspace dependencies into a self-contained local directory for offline air-gap execution",
  builder: ((yargs: Argv) => {
    return yargs
      .positional("path", {
        description: "Path to the workspace or package directory (defaults to current working directory)",
        type: "string",
        default: ".",
      })
      .option("out", {
        alias: "o",
        description: "Target vendor directory (defaults to ./vendor)",
        type: "string",
        default: "vendor",
      })
      .option("cache", {
        description: "Store raw .zip distribution archives alongside extracted files in vendor directory",
        type: "boolean",
        default: true,
      })
      .option("json", {
        description: "Output vendoring result summary as JSON",
        type: "boolean",
        default: false,
      });
  }) as CommandModule<{}, VendorArgs>["builder"],
  handler: async (args) => {
    const cwd = path.resolve(args.path || ".");
    const outDir = path.resolve(cwd, args.out || "vendor");
    const saveArchives = args.cache !== false;

    if (!existsSync(cwd)) {
      throw new CliError(`Error: Workspace path does not exist: ${cwd}`, {
        exitCode: 1,
        code: "WORKSPACE_NOT_FOUND",
      });
    }

    const packagesToVendor: { name: string; version?: string | undefined }[] = [];
    const manifestPath = path.join(cwd, MANIFEST_FILENAME);
    const lockfile = readLockfile(cwd);

    if (existsSync(manifestPath)) {
      try {
        const manifest = parseModelScriptYaml(readFileSync(manifestPath, "utf-8"), manifestPath);
        const deps = manifest.dependencies ?? {};
        for (const [depName, depVer] of Object.entries(deps)) {
          if (typeof depVer === "string" && !isRemoteDependency(depVer) && !depVer.startsWith("file:")) {
            const cleanVer = depVer.replace(/^[\^~>=<]/, "");
            packagesToVendor.push({ name: depName, version: cleanVer });
          }
        }
      } catch (err) {
        throw new CliError(`Error: Failed to parse ${MANIFEST_FILENAME} at ${manifestPath}`, {
          exitCode: 1,
          code: "INVALID_MANIFEST",
          cause: err,
        });
      }
    }

    const packageMoPath = path.join(cwd, "package.mo");
    if (existsSync(packageMoPath)) {
      try {
        const moContent = readFileSync(packageMoPath, "utf-8");
        const usesDeps = parsePackageUses(moContent);
        for (const [depName, depVer] of Object.entries(usesDeps)) {
          if (!packagesToVendor.some((p) => p.name === depName)) {
            const normalizedVer = DependencySolver.normalizeModelicaVersion(depVer);
            packagesToVendor.push({ name: depName, version: normalizedVer });
          }
        }
      } catch {
        // ignore
      }
    }

    if (packagesToVendor.length === 0) {
      if (!args.json) {
        console.log("No dependencies found in workspace to vendor.");
      } else {
        console.log(JSON.stringify({ status: "empty", vendoredCount: 0 }));
      }
      return;
    }

    const API_URL = normalizeApiUrl();
    const token = getToken();
    const headers = buildApiHeaders({ token: token ?? "" });

    const provider: PackageVersionProvider = {
      async getVersions(pkgName: string): Promise<string[]> {
        try {
          const data: {
            versions?: Array<string | { version: string }> | undefined;
            version?: string | undefined;
          } = await fetchPackageMetadata(API_URL, pkgName, token ?? "");
          if (Array.isArray(data.versions)) {
            return data.versions.map((v) => (typeof v === "string" ? v : v.version));
          }
          if (typeof data.version === "string") return [data.version];
          return [];
        } catch {
          return [];
        }
      },
      async getManifest(pkgName: string, ver: string): ReturnType<PackageVersionProvider["getManifest"]> {
        try {
          return await fetchPackageVersionMetadata(API_URL, pkgName, ver, token ?? "");
        } catch {
          return null;
        }
      },
    };

    const solver = new DependencySolver(provider);
    const rootRequirements = packagesToVendor.map((p) => ({
      name: p.name,
      range: p.version || "*",
      source: "project",
    }));

    if (!args.json) {
      console.log(`Resolving transitive dependency tree for ${rootRequirements.length} root package(s)...`);
    }

    const solution = await solver.solve(rootRequirements);
    if (!solution.success) {
      throw new CliError(`❌ Dependency resolution failed:\n${solution.error}`, {
        exitCode: 1,
        code: "DEPENDENCY_RESOLUTION_FAILED",
      });
    }

    mkdirSync(outDir, { recursive: true });
    const archivesDir = path.join(outDir, "archives");
    if (saveArchives) {
      mkdirSync(archivesDir, { recursive: true });
    }

    const vendorManifest: VendorManifest = {
      version: "1.0.0",
      generatedAt: new Date().toISOString(),
      sourceWorkspace: cwd,
      packages: {},
    };

    for (const pkgName of solution.order) {
      const resolvedVersion = solution.packages[pkgName]?.version;
      if (!resolvedVersion) continue;

      if (!args.json) {
        console.log(`Vendoring ${pkgName}@${resolvedVersion}...`);
      }

      const packagePath = pkgName.startsWith("@")
        ? pkgName.split("/").map(encodeURIComponent).join("/")
        : encodeURIComponent(pkgName);
      const downloadUrl = `${API_URL}/api/v1/packages/${packagePath}/${encodeURIComponent(resolvedVersion)}/download`;

      let buffer: Buffer;
      let integrity: string;

      const lockedPkg = lockfile?.packages[pkgName];
      const lockedIntegrity = lockedPkg?.integrity;

      if (lockedIntegrity && defaultPackageStore.hasPackage(pkgName, resolvedVersion, lockedIntegrity)) {
        const cachedArchive = defaultPackageStore.getCachedArchive(lockedIntegrity);
        if (cachedArchive) {
          buffer = cachedArchive;
          integrity = lockedIntegrity;
        } else {
          const storePath = defaultPackageStore.getPackageStorePath(pkgName, resolvedVersion, lockedIntegrity);
          const zip = new AdmZip();
          zip.addLocalFolder(storePath);
          buffer = zip.toBuffer();
          integrity = lockedIntegrity;
        }
      } else {
        const dlRes = await fetchWithTimeout(downloadUrl, { headers });
        if (!dlRes.ok) {
          throw new Error(`Failed to download ${pkgName}@${resolvedVersion} (${dlRes.status}): ${dlRes.statusText}`);
        }
        const ab = await dlRes.arrayBuffer();
        buffer = Buffer.from(ab);
        integrity = computeBufferIntegrity(buffer);
      }

      // Store in global store for fast caching
      defaultPackageStore.extractToStore(pkgName, resolvedVersion, integrity, buffer);

      // Extract to vendor directory: vendor/<sanitizedName>/<version>/
      const sanitizedName = pkgName.replace(/^@/, "").replace(/[/\\]/g, "-");
      const targetPkgDir = path.join(outDir, sanitizedName, resolvedVersion);
      mkdirSync(targetPkgDir, { recursive: true });

      const zip = new AdmZip(buffer);
      zip.extractAllTo(targetPkgDir, true);

      let archiveRelPath: string | undefined;
      if (saveArchives) {
        const archiveFilename = `${sanitizedName}-${resolvedVersion}.zip`;
        const archiveFile = path.join(archivesDir, archiveFilename);
        writeFileSync(archiveFile, buffer);
        archiveRelPath = path.relative(outDir, archiveFile);
      }

      vendorManifest.packages[pkgName] = {
        version: resolvedVersion,
        integrity,
        directory: path.relative(outDir, targetPkgDir),
        archive: archiveRelPath,
        dependencies: solution.packages[pkgName]?.dependencies,
      };
    }

    const manifestJsonPath = path.join(outDir, "vendor-manifest.json");
    writeFileSync(manifestJsonPath, JSON.stringify(vendorManifest, null, 2), "utf-8");

    if (args.json) {
      console.log(
        JSON.stringify({
          status: "success",
          outDir,
          vendoredCount: Object.keys(vendorManifest.packages).length,
          packages: vendorManifest.packages,
        }),
      );
    } else {
      console.log(
        `\n✅ Vendored ${Object.keys(vendorManifest.packages).length} package(s) into: ${path.relative(cwd, outDir) || outDir}`,
      );
      console.log(`Manifest written to: ${path.relative(cwd, manifestJsonPath)}`);
      console.log("Your workspace can now be built completely offline without registry connectivity.\n");
    }
  },
};
