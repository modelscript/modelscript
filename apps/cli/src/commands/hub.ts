// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, fetchWithTimeout, normalizeApiUrl, verifyAdminSudo } from "../util/api-client.js";
import { getApiUrl, getToken } from "../util/auth.js";
import { CliError } from "../util/cli-error.js";

export type HubProfile = "standalone" | "internal" | "federated" | "federated-lite" | "corporate" | "flagship";

export interface HubInitArgs {
  profile?: string | undefined;
  dir?: string | undefined;
  port?: number | undefined;
  domain?: string | undefined;
  adminUser?: string | undefined;
  adminEmail?: string | undefined;
  adminPass?: string | undefined;
  tunnelToken?: string | undefined;
  yes?: boolean | undefined;
}

function prompt(question: string, defaultValue = ""): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const displayPrompt = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
  return new Promise((resolve) => {
    rl.question(displayPrompt, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue);
    });
  });
}

function checkPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => {
      try {
        server.close();
      } catch {}
      resolve(false);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

export function generateEnvConfig(options: {
  profile: HubProfile;
  port: number;
  domain: string;
  adminUser: string;
  adminEmail: string;
  adminPass: string;
  jwtSecret: string;
  tunnelToken?: string | undefined;
}): string {
  const lines: string[] = [
    `# ModelScript Hub Configuration (${options.profile.toUpperCase()} profile)`,
    `# Generated at ${new Date().toISOString()}`,
    ``,
    `NODE_ENV=production`,
    `PORT=${options.port}`,
    `JWT_SECRET=${options.jwtSecret}`,
    ``,
    `# Initial Instance Administrator Provisioning & Headless Preinstall`,
    `AUTO_SEED_ADMIN=true`,
    `ADMIN_INIT_USERNAME=${options.adminUser}`,
    `ADMIN_INIT_EMAIL=${options.adminEmail}`,
    `ADMIN_INIT_PASSWORD=${options.adminPass}`,
    ``,
  ];

  if (options.profile === "standalone") {
    lines.push(
      `# Standalone Sandbox Defaults`,
      `DEPLOYMENT_PRESET=local`,
      `MSX_FEDERATION_MODE=disabled`,
      `FEDERATION_MODE=disabled`,
      `EMAIL_DRIVER=console`,
      `PUBLIC_URL=http://localhost:${options.port}`,
      `SEED_EXAMPLES=true`,
    );
  } else if (options.profile === "internal" || options.profile === "corporate") {
    lines.push(
      `# Corporate Intranet Defaults`,
      `DEPLOYMENT_PRESET=enterprise`,
      `MSX_FEDERATION_MODE=disabled`,
      `FEDERATION_MODE=disabled`,
      `EMAIL_DRIVER=smtp`,
      `PUBLIC_URL=http://${options.domain || "modelscript.internal"}:${options.port}`,
      `# OIDC / SAML SSO Integration`,
      `# OIDC_ISSUER_URL=https://login.microsoftonline.com/<tenant>/v2.0`,
      `# OIDC_CLIENT_ID=your-oidc-client-id`,
      `# OIDC_CLIENT_SECRET=your-oidc-client-secret`,
      `# OIDC_ADMIN_GROUP=Engineering-Admins`,
      `# SMTP Relay`,
      `# SMTP_HOST=smtp.internal.company.com`,
      `# SMTP_PORT=587`,
    );
  } else if (options.profile === "flagship") {
    lines.push(
      `# Public Flagship Hub Defaults (modelscript.net + modelscript.org)`,
      `DEPLOYMENT_PRESET=flagship`,
      `MSX_FEDERATION_MODE=open`,
      `FEDERATION_MODE=open`,
      `PUBLIC_DOMAIN=${options.domain || "modelscript.net"}`,
      `DOCS_DOMAIN=modelscript.org`,
      `PUBLIC_URL=https://${options.domain || "modelscript.net"}`,
      `EMAIL_DRIVER=smtp`,
      `# Cloudflare Zero Trust Tunnel (Zero Open Inbound Ports)`,
      options.tunnelToken ? `CLOUDFLARE_TUNNEL_TOKEN=${options.tunnelToken}` : `# CLOUDFLARE_TUNNEL_TOKEN=eyJh...`,
      `# Turnstile & SMTP`,
      `# TURNSTILE_SECRET_KEY=0x4AAAAAA...`,
      `# SENDGRID_API_KEY=SG...`,
    );
  } else if (options.profile === "federated" || options.profile === "federated-lite") {
    lines.push(
      `# Public Fediverse Node Defaults`,
      `DEPLOYMENT_PRESET=federated`,
      `MSX_FEDERATION_MODE=mesh`,
      `FEDERATION_MODE=mesh`,
      `PUBLIC_DOMAIN=${options.domain}`,
      `PUBLIC_URL=https://${options.domain}`,
      `EMAIL_DRIVER=smtp`,
      `# Cloudflare Zero Trust Tunnel (for zero open ports / homelab NAT)`,
      options.tunnelToken ? `CLOUDFLARE_TUNNEL_TOKEN=${options.tunnelToken}` : `# CLOUDFLARE_TUNNEL_TOKEN=eyJh...`,
      `# Cloudflare Turnstile bot protection`,
      `# TURNSTILE_SECRET_KEY=0x4AAAAAA...`,
      `# SMTP Outbound`,
      `# SMTP_HOST=smtp.sendgrid.net`,
      `# SMTP_PORT=587`,
    );
  } else if (options.profile === "airgap") {
    lines.push(
      `# Air-Gapped High-Assurance Appliance Defaults`,
      `DEPLOYMENT_PRESET=enterprise`,
      `AIRGAP_ENFORCED=true`,
      `ENTERPRISE_APPLIANCE=true`,
      `MSX_FEDERATION_MODE=disabled`,
      `FEDERATION_MODE=disabled`,
      `EMAIL_DRIVER=console`,
      `PUBLIC_URL=http://${options.domain || "localhost"}:${options.port}`,
    );
  }

  return lines.join("\n") + "\n";
}

export const generateEnvTemplate = generateEnvConfig;

export const HubInit: CommandModule<{}, HubInitArgs> = {
  command: "init",
  describe: "Initialize a ModelScript hub node with tailored profile configurations",
  builder: (yargs) => {
    return yargs
      .option("profile", {
        alias: "p",
        description:
          "Deployment profile: 'standalone' | 'internal' | 'corporate' | 'federated' | 'federated-lite' | 'flagship'",
        choices: ["standalone", "internal", "corporate", "federated", "federated-lite", "flagship"],
        type: "string",
      })
      .option("dir", {
        alias: "d",
        description: "Target directory to write configuration files into",
        type: "string",
        default: ".",
      })
      .option("port", {
        description: "API server port",
        type: "number",
        default: 3000,
      })
      .option("domain", {
        description: "Public domain for federated or internal node",
        type: "string",
      })
      .option("admin-user", {
        description: "Initial administrator username",
        type: "string",
        default: "admin",
      })
      .option("admin-email", {
        description: "Initial administrator email address",
        type: "string",
        default: "admin@modelscript.local",
      })
      .option("admin-pass", {
        description: "Initial administrator password",
        type: "string",
      })
      .option("tunnel-token", {
        description: "Cloudflare Tunnel token for zero-open-ports ingress",
        type: "string",
      })
      .option("yes", {
        alias: "y",
        description: "Skip interactive prompts and accept all defaults",
        type: "boolean",
        default: false,
      }) as unknown as Argv<HubInitArgs>;
  },
  handler: async (args) => {
    const isInteractive = !args.yes && process.stdin.isTTY;
    const targetDir = path.resolve(args.dir || ".");

    console.log("\n🚀 ModelScript Hub Node Deployment Initializer\n");

    let profile: HubProfile = (args.profile as HubProfile) || "standalone";
    if (isInteractive && !args.profile) {
      console.log("Select a deployment profile:");
      console.log("  1) standalone     - Local workstation sandbox, zero-ops SQLite, console mailer");
      console.log("  2) federated-lite - Lightweight federated node (embedded SQLite only, low RAM ~1-2GB)");
      console.log("  3) federated      - Full federated node with TimescaleDB telemetry streaming (~4GB RAM)");
      console.log("  4) corporate      - Corporate intranet appliance, OIDC/SSO, air-gapped security");
      console.log("  5) flagship       - Public flagship hub cluster for modelscript.net & modelscript.org");
      const answer = await prompt("Choose profile (1-5)", "1");
      if (answer === "2" || answer.toLowerCase() === "federated-lite") profile = "federated-lite";
      else if (answer === "3" || answer.toLowerCase() === "federated") profile = "federated";
      else if (answer === "4" || answer.toLowerCase() === "corporate" || answer.toLowerCase() === "internal")
        profile = "corporate";
      else if (answer === "5" || answer.toLowerCase() === "flagship") profile = "flagship";
      else profile = "standalone";
    }

    let port = args.port || 3001;
    if (isInteractive) {
      const portInput = await prompt("API server port", String(port));
      port = parseInt(portInput, 10) || 3001;
    }

    // Check port availability
    const portFree = await checkPortFree(port);
    if (!portFree) {
      console.warn(`⚠️  Warning: Port ${port} is currently in use by another process.`);
    }

    let domain =
      args.domain ||
      (profile === "federated" || profile === "federated-lite"
        ? "hub.example.com"
        : profile === "flagship"
          ? "modelscript.net"
          : "localhost");
    if (isInteractive && profile !== "standalone" && !args.domain) {
      domain = await prompt("Node domain name", domain);
    }

    const adminUser = args.adminUser || "admin";
    let adminEmail = args.adminEmail || `admin@${domain}`;
    if (isInteractive && !args.adminEmail) {
      adminEmail = await prompt("Administrator email", adminEmail);
    }

    let adminPass = args.adminPass;
    if (!adminPass) {
      adminPass = isInteractive ? await prompt("Administrator password (leave blank to auto-generate)", "") : "";
      if (!adminPass) {
        adminPass = crypto.randomBytes(12).toString("base64url");
      }
    }

    const jwtSecret = crypto.randomBytes(32).toString("hex");

    const envContent = generateEnvConfig({
      profile,
      port,
      domain,
      adminUser,
      adminEmail,
      adminPass,
      jwtSecret,
      tunnelToken: args.tunnelToken,
    });

    const envPath = path.join(targetDir, ".env");
    if (existsSync(envPath) && !args.yes) {
      if (isInteractive) {
        const overwrite = await prompt(".env already exists. Overwrite? (y/N)", "N");
        if (overwrite.toLowerCase() !== "y") {
          console.log("Initialization aborted.");
          return;
        }
      }
    }

    writeFileSync(envPath, envContent, "utf-8");
    console.log(`\n✅ Generated configuration in ${envPath}`);
    console.log(`   Profile:           ${profile}`);
    console.log(`   Admin User:        ${adminUser}`);
    console.log(`   Admin Email:       ${adminEmail}`);
    console.log(`   Admin Password:    ${adminPass}`);
    console.log(`   JWT Secret:        [Configured securely: 256-bit]`);
    if (args.tunnelToken) {
      console.log(`   Cloudflare Tunnel: [Configured token-driven ingress (zero open ports)]`);
    }

    console.log("\n🚀 Next Steps to Boot Your Node:");
    if (profile === "flagship") {
      console.log("  1. Review .env and ensure Cloudflare Tunnel token and domains are configured");
      console.log(
        "  2. docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env --profile flagship up -d",
      );
      console.log("  3. Access Web Platform at https://modelscript.net (Docs at https://modelscript.org)");
    } else if (profile === "federated" || profile === "federated-lite") {
      console.log("  1. Review .env and ensure domain DNS or Cloudflare Tunnel is configured");
      console.log(`  2. docker compose --profile ${profile} up -d`);
      console.log(`  3. Access via https://${domain}`);
    } else if (profile === "corporate" || profile === "internal") {
      console.log("  1. Review .env and configure allowed email domains or OIDC parameters");
      console.log("  2. docker compose --profile corporate up -d");
      console.log(`  3. Access via http://${domain}:${port}`);
    } else {
      console.log("  1. docker compose --profile standalone up -d");
      console.log("     (or run natively: npm run start --workspace=@modelscript/api)");
      console.log(`  2. Access Web Portal at http://localhost:3000`);
      console.log(`  3. Access API at http://localhost:${port}`);
    }
    console.log("");
  },
};

interface HubReadinessProbe {
  status?: string | undefined;
  environment?: string | undefined;
  timestamp?: string | undefined;
  checks?:
    | {
        exportControls?:
          | {
              status?: string | undefined;
              sanctionedCountriesCount?: number | undefined;
              sanctionedRegionsCount?: number | undefined;
            }
          | undefined;
        services?:
          | {
              geolocation?: { dbLoaded?: boolean | undefined } | undefined;
              mailer?: { driver?: string | undefined } | undefined;
              database?: { hasAdminUser?: boolean | undefined } | undefined;
            }
          | undefined;
        secrets?:
          | {
              jwtSecretIsSecure?: boolean | undefined;
              turnstileConfigured?: boolean | undefined;
            }
          | undefined;
      }
    | undefined;
}

export const HubStatus: CommandModule<{}, { url?: string | undefined }> = {
  command: "status [url]",
  describe: "Query the compliance and health readiness probe of a ModelScript node",
  builder: (yargs) => {
    return yargs.positional("url", {
      description: "Base URL of the ModelScript hub (defaults to http://localhost:3001)",
      type: "string",
      default: "http://localhost:3001",
    }) as unknown as Argv<{ url?: string | undefined }>;
  },
  handler: async (args) => {
    const baseUrl = normalizeApiUrl(args.url || process.env["MSX_HUB_URL"] || getApiUrl());
    const probeUrl = `${baseUrl}/api/v1/compliance/readiness`;

    console.log(`\n🔍 Probing ModelScript Hub at ${baseUrl}...\n`);
    try {
      const response = await fetchWithTimeout(probeUrl, { timeoutMs: 3000, retries: 0 });
      if (response.ok) {
        const data = (await response.json()) as HubReadinessProbe;
        if (data && data.checks) {
          console.log(
            `Status:           ${data.status === "ready" ? "🟢 READY" : "🟡 " + (data.status || "UNKNOWN").toUpperCase()}`,
          );
          console.log(`Environment:      ${data.environment || "production"}`);
          console.log(`Timestamp:        ${data.timestamp || new Date().toISOString()}`);
          console.log("\nCompliance & Controls:");
          console.log(
            `  Export Controls:   ${data.checks.exportControls?.status ?? "active"} (${data.checks.exportControls?.sanctionedCountriesCount ?? 0} countries, ${data.checks.exportControls?.sanctionedRegionsCount ?? 0} regions)`,
          );
          console.log(
            `  GeoIP Database:    ${data.checks.services?.geolocation?.dbLoaded ? "Active (.mmdb)" : "Offline Subnet Fallback"}`,
          );
          console.log(`  Mailer Transport:  ${data.checks.services?.mailer?.driver ?? "console"}`);
          console.log(`  JWT Configuration: ${data.checks.secrets?.jwtSecretIsSecure ? "Secure" : "Insecure/Default"}`);
          console.log(
            `  Bot Mitigation:    ${data.checks.secrets?.turnstileConfigured ? "Turnstile Configured" : "None/Disabled"}`,
          );
          console.log(
            `  Admin User:        ${data.checks.services?.database?.hasAdminUser ? "Provisioned" : "Missing"}`,
          );
          console.log("");
          return;
        }
      }

      // Community Edition or fallback readiness probe via /health/ready
      const readyRes = await fetchWithTimeout(`${baseUrl}/health/ready`, { timeoutMs: 3000, retries: 0 });
      if (readyRes.ok || readyRes.status === 503) {
        const readyData = (await readyRes.json()) as {
          status?: string;
          ready?: boolean;
          edition?: string;
          instanceName?: string;
          federationMode?: string;
          maintenanceLevel?: string;
          database?: {
            open?: boolean;
            schemaVersion?: string | null;
            pendingMigrations?: number;
            checksumMatch?: boolean;
          };
          mqtt?: string;
          historian?: string;
          timestamp?: string;
        };

        console.log(
          `Status:             ${readyData.ready || readyData.status === "ready" ? "🟢 READY" : "🟡 " + (readyData.status || "DEGRADED").toUpperCase()}`,
        );
        console.log(`Edition:            ${(readyData.edition || "ce").toUpperCase()}`);
        console.log(`Instance:           ${readyData.instanceName || "ModelScript Network"}`);
        console.log(`Federation Mode:    ${readyData.federationMode || "open"}`);
        console.log(`Maintenance Mode:   ${readyData.maintenanceLevel || "off"}`);
        console.log(`Timestamp:          ${readyData.timestamp || new Date().toISOString()}`);
        console.log("\nSubsystem Readiness:");
        console.log(`  SQLite Database:  ${readyData.database?.open ? "Connected" : "Closed"}`);
        console.log(`  Schema Version:   ${readyData.database?.schemaVersion || "None"}`);
        console.log(`  Pending Migs:     ${readyData.database?.pendingMigrations ?? 0}`);
        console.log(`  Checksum Match:   ${readyData.database?.checksumMatch !== false ? "Verified" : "Mismatch"}`);
        console.log(`  MQTT Broker:      ${readyData.mqtt || "unavailable"}`);
        console.log(`  Historian Pool:   ${readyData.historian || "unavailable"}`);
        console.log("");
        return;
      }

      const healthRes = await fetchWithTimeout(`${baseUrl}/health`, { timeoutMs: 3000, retries: 0 });
      const healthData = (await healthRes.json()) as {
        status?: string;
        edition?: string;
        mqtt?: string;
        historian?: string;
      };
      console.log(
        `Status:           ${healthData.status === "ok" ? "🟢 READY" : "🟡 " + (healthData.status || "UNKNOWN").toUpperCase()}`,
      );
      console.log(`Edition:          ${(healthData.edition || "ce").toUpperCase()}`);
      console.log(`MQTT Broker:      ${healthData.mqtt || "unavailable"}`);
      console.log(`Historian Pool:   ${healthData.historian || "unavailable"}`);
      console.log("");
    } catch (err: unknown) {
      throw new CliError(
        `❌ Failed to connect to node at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        {
          exitCode: 1,
          code: "HUB_CONNECTION_FAILED",
          cause: err,
        },
      );
    }
  },
};

export interface HubUpgradeArgs {
  url?: string | undefined;
  tag?: string | undefined;
  profile?: string | undefined;
  composeDir?: string | undefined;
  dryRun?: boolean | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

async function resolveHubAuthContext(args: {
  apiUrl?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}): Promise<{ baseUrl: string; token: string | undefined; sudoToken: string | undefined }> {
  const baseUrl = normalizeApiUrl(args.apiUrl || args.url || process.env["MSX_HUB_URL"] || getApiUrl());
  const token = (args.token || process.env["MSX_TOKEN"] || getToken() || "").trim() || undefined;
  let sudoToken = (args.sudoToken || process.env["MODELSCRIPT_SUDO_TOKEN"] || "").trim() || undefined;
  const sudoPassword = (args.sudoPassword || process.env["MODELSCRIPT_SUDO_PASSWORD"] || "").trim() || undefined;

  if (!sudoToken && sudoPassword && token) {
    sudoToken = await verifyAdminSudo(baseUrl, token, { password: sudoPassword });
  }

  return { baseUrl, token, sudoToken };
}

/** Wraps `apiRequest` to log hub action failures and mark `process.exitCode = 1` on `ApiError`. */
async function hubApiCall<T>(actionLabel: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof ApiError) {
      console.error(`❌ ${actionLabel} failed (${err.status}): ${err.message}`);
      process.exitCode = 1;
    }
    throw err;
  }
}

export async function runHubUpgrade(args: HubUpgradeArgs): Promise<{
  success: boolean;
  rolledBack: boolean;
  previousTag: string;
  targetTag: string;
  backupFileName: string | null;
  composeCommand: string;
}> {
  const { baseUrl, token: authToken, sudoToken } = await resolveHubAuthContext(args);
  const targetTag = (args.tag || "latest").trim();
  const profile = (args.profile || "federated-lite").trim();
  const composeDir = path.resolve(process.cwd(), args.composeDir || ".");
  const dryRun = Boolean(args.dryRun);

  // Detect previous IMAGE_TAG from .env in composeDir or environment
  let previousTag = process.env["IMAGE_TAG"] || "latest";
  const envPath = path.join(composeDir, ".env");
  if (existsSync(envPath)) {
    try {
      const envContent = readFileSync(envPath, "utf8");
      const match = envContent.match(/^IMAGE_TAG=(.+)$/m);
      if (match?.[1]) {
        previousTag = match[1].trim().replace(/^["']|["']$/g, "");
      }
    } catch {
      // Ignore read errors
    }
  }

  console.log(`\n🚀 ModelScript Network Hub Rolling Upgrade Orchestrator`);
  console.log(`   Target Node:   ${baseUrl}`);
  console.log(`   Compose Dir:   ${composeDir}`);
  console.log(`   Profile:       ${profile}`);
  console.log(`   Version Tag:   ${previousTag} -> ${targetTag}`);
  console.log(`   Mode:          ${dryRun ? "DRY RUN (no mutations)" : "LIVE UPGRADE"}\n`);

  // Step 1: Pre-upgrade readiness probe via /health/ready
  let preUpgradeReady = false;
  try {
    const readyRes = await fetchWithTimeout(`${baseUrl}/health/ready`, { timeoutMs: 3000, retries: 0 });
    if (readyRes.ok) {
      preUpgradeReady = true;
      console.log(`✅ [1/4] Pre-upgrade readiness check passed (/health/ready = 200)`);
    } else {
      const healthRes = await fetchWithTimeout(`${baseUrl}/health`, { timeoutMs: 3000, retries: 0 });
      preUpgradeReady = healthRes.ok;
      console.log(`⚠️  [1/4] /health/ready returned ${readyRes.status}; fallback /health=${healthRes.status}`);
    }
  } catch (err) {
    console.warn(
      `⚠️  [1/4] Node at ${baseUrl} not reachable prior to upgrade (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  // Step 2: Enter read_only maintenance mode & create pre-upgrade hot backup if token provided
  let backupFileName: string | null = null;
  let maintenanceActivated = false;
  if (authToken) {
    if (dryRun) {
      console.log(`🔍 [2/4] [Dry-Run] Would PATCH ${baseUrl}/api/v1/admin/settings { maintenanceLevel: "read_only" }`);
      console.log(`🔍 [2/4] [Dry-Run] Would POST  ${baseUrl}/api/v1/admin/backups  { label: "pre-upgrade" }`);
    } else {
      try {
        await apiRequest(baseUrl, "patch", "/api/v1/admin/settings", {
          token: authToken,
          sudoToken,
          body: {
            maintenanceLevel: "read_only",
            maintenanceMode: true,
          },
        });
        maintenanceActivated = true;
        console.log(`🔒 [2/4] Activated read_only maintenance mode on ${baseUrl}`);
      } catch (err) {
        if (err instanceof ApiError) {
          console.warn(`⚠️  [2/4] Failed to set read_only maintenance mode (HTTP ${err.status})`);
        } else {
          console.warn(
            `⚠️  [2/4] Maintenance mode request failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      try {
        const data = await apiRequest(baseUrl, "post", "/api/v1/admin/backups", {
          token: authToken,
          sudoToken,
          body: { label: "pre-upgrade" },
        });
        backupFileName = data.backup.fileName || "pre-upgrade.db";
        console.log(`💾 [2/4] Created pre-upgrade hot backup: ${backupFileName}`);
      } catch (err) {
        if (err instanceof ApiError) {
          console.warn(`⚠️  [2/4] Pre-upgrade backup endpoint returned HTTP ${err.status}`);
        } else {
          console.warn(
            `⚠️  [2/4] Pre-upgrade backup request failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } else {
    console.log(`ℹ️  [2/4] No --token / MSX_TOKEN provided; skipping API maintenance lock & hot backup trigger`);
  }

  // Step 3: Docker Compose pull & rolling update
  const composeArgsBase = [
    "compose",
    "-f",
    "docker-compose.yml",
    "-f",
    "docker-compose.prod.yml",
    "--profile",
    profile,
  ];
  const composeCommand = `IMAGE_TAG=${targetTag} docker ${composeArgsBase.join(" ")} pull && IMAGE_TAG=${targetTag} docker ${composeArgsBase.join(" ")} up -d --wait`;

  let rolledBack = false;
  let upgradeSuccess = true;

  if (dryRun) {
    console.log(`🔍 [3/4] [Dry-Run] Would execute in ${composeDir}:`);
    console.log(`         ${composeCommand}`);
  } else {
    console.log(`⚙️  [3/4] Executing rolling update: ${composeCommand}`);
    const envWithTag = { ...process.env, IMAGE_TAG: targetTag };
    const pullRes = spawnSync("docker", [...composeArgsBase, "pull"], {
      cwd: composeDir,
      env: envWithTag,
      stdio: "inherit",
    });
    const upRes =
      pullRes.status === 0
        ? spawnSync("docker", [...composeArgsBase, "up", "-d", "--wait"], {
            cwd: composeDir,
            env: envWithTag,
            stdio: "inherit",
          })
        : pullRes;

    // Verify post-upgrade /health/ready
    let postHealthy = upRes.status === 0;
    if (postHealthy) {
      try {
        const postRes = await fetchWithTimeout(`${baseUrl}/health/ready`, { timeoutMs: 3000, retries: 0 });
        postHealthy = postRes.ok;
      } catch {
        postHealthy = false;
      }
    }

    if (!postHealthy) {
      upgradeSuccess = false;
      rolledBack = true;
      console.error(`❌ [3/4] Post-upgrade readiness check failed! Rolling back to IMAGE_TAG=${previousTag}...`);
      const rollbackEnv = { ...process.env, IMAGE_TAG: previousTag };
      spawnSync("docker", [...composeArgsBase, "up", "-d", "--wait"], {
        cwd: composeDir,
        env: rollbackEnv,
        stdio: "inherit",
      });
    } else {
      console.log(`✅ [3/4] Containers updated and post-upgrade /health/ready verified`);
    }
  }

  // Step 4: Restore maintenance mode to off & print summary table
  if (authToken && (maintenanceActivated || dryRun)) {
    if (dryRun) {
      console.log(`🔍 [4/4] [Dry-Run] Would PATCH ${baseUrl}/api/v1/admin/settings { maintenanceLevel: "off" }`);
    } else {
      try {
        await apiRequest(baseUrl, "patch", "/api/v1/admin/settings", {
          token: authToken,
          sudoToken,
          body: {
            maintenanceLevel: "off",
            maintenanceMode: false,
          },
        });
        console.log(`🔓 [4/4] Restored maintenance mode to 'off'`);
      } catch (err) {
        console.warn(
          `⚠️  [4/4] Could not automatically clear maintenance mode: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    console.log(`✅ [4/4] Upgrade workflow finalized`);
  }

  console.log(`\n┌──────────────────────────┬────────────────────────────────────────────────┐`);
  console.log(`│ Phase                    │ Result                                         │`);
  console.log(`├──────────────────────────┼────────────────────────────────────────────────┤`);
  console.log(`│ Pre-Upgrade Readiness    │ ${(preUpgradeReady ? "READY" : "UNREACHABLE / SKIPPED").padEnd(46)} │`);
  console.log(
    `│ Hot Backup Snapshot      │ ${(backupFileName || (dryRun && authToken ? "DRY-RUN (pre-upgrade)" : "SKIPPED")).padEnd(46)} │`,
  );
  console.log(`│ Target Image Tag         │ ${targetTag.padEnd(46)} │`);
  console.log(`│ Rollback Triggered       │ ${(rolledBack ? `YES -> ${previousTag}` : "NO").padEnd(46)} │`);
  console.log(`│ Final Status             │ ${(upgradeSuccess ? "SUCCESS" : "ROLLED BACK").padEnd(46)} │`);
  console.log(`└──────────────────────────┴────────────────────────────────────────────────┘\n`);

  return {
    success: upgradeSuccess,
    rolledBack,
    previousTag,
    targetTag,
    backupFileName,
    composeCommand,
  };
}

export const HubUpgrade: CommandModule<object, HubUpgradeArgs> = {
  command: "upgrade [url]",
  describe: "Orchestrate a safe zero-downtime rolling upgrade with pre-upgrade backup and automatic rollback",
  builder: (yargs: Argv): Argv<HubUpgradeArgs> => {
    return yargs
      .positional("url", {
        type: "string",
        describe: "Base URL of the ModelScript Network hub node",
        default: "http://localhost:3001",
      })
      .option("tag", {
        type: "string",
        describe: "Target Docker IMAGE_TAG to deploy",
        default: "latest",
      })
      .option("profile", {
        type: "string",
        describe: "Docker Compose profile to run",
        default: "federated-lite",
      })
      .option("compose-dir", {
        type: "string",
        describe: "Directory containing docker-compose.yml and docker-compose.prod.yml",
        default: ".",
      })
      .option("dry-run", {
        type: "boolean",
        describe: "Print upgrade steps and compose commands without mutating state",
        default: false,
      })
      .option("token", {
        type: "string",
        describe: "Admin Bearer JWT token for maintenance lock and hot backup (or set MSX_TOKEN)",
      })
      .option("sudo-token", {
        type: "string",
        describe: "Admin step-up sudo token (or set MODELSCRIPT_SUDO_TOKEN)",
      })
      .option("sudo-password", {
        type: "string",
        describe: "Admin password for step-up sudo verification (or set MODELSCRIPT_SUDO_PASSWORD)",
      });
  },
  handler: async (args) => {
    const result = await runHubUpgrade(args);
    if (!result.success) {
      throw new CliError("Hub upgrade failed.", {
        exitCode: 1,
        code: "HUB_UPGRADE_FAILED",
      });
    }
  },
};

export interface HubAccountsArgs {
  action?: string | undefined;
  username?: string | undefined;
  userId?: number | undefined;
  role?: string | undefined;
  status?: string | undefined;
  days?: number | undefined;
  apiUrl?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

export async function runHubAccounts(args: HubAccountsArgs): Promise<Record<string, unknown>> {
  const { baseUrl, token, sudoToken } = await resolveHubAuthContext(args);

  const action = (args.action || "list").toLowerCase();
  if (action === "prune") {
    const data = await hubApiCall("Prune remote accounts", () =>
      apiRequest(baseUrl, "post", "/api/v1/admin/federation/prune", {
        token,
        sudoToken,
        body: { remoteAccountDays: args.days ?? 90 },
      }),
    );
    console.log(`✅ Pruned remote accounts:`, data);
    return data;
  }

  if (action === "modify") {
    let targetId = args.userId;
    if (!targetId && args.username) {
      const username = args.username;
      const listData = await hubApiCall("Lookup user", () =>
        apiRequest(baseUrl, "get", "/api/v1/admin/users", {
          token,
          sudoToken,
          query: { q: username },
        }),
      );
      const match = listData.users?.find((u) => u.username.toLowerCase() === username.toLowerCase());
      targetId = match?.id;
    }
    if (!targetId) {
      throw new Error(`Could not resolve user '${args.username || args.userId}'`);
    }
    type AdminUserPatchBody = ApiPaths["/api/v1/admin/users/{id}"]["patch"]["body"];
    const patchBody: AdminUserPatchBody = {};
    if (args.role) {
      const validRoles = ["user", "moderator", "auditor", "admin"] as const;
      if (!(validRoles as readonly string[]).includes(args.role)) {
        throw new Error(`Invalid role '${args.role}'. Expected one of: ${validRoles.join(", ")}`);
      }
      patchBody.role = args.role as NonNullable<AdminUserPatchBody["role"]>;
    }
    if (args.status) {
      const validStatuses = ["active", "frozen", "suspended", "pending_verification"] as const;
      if (!(validStatuses as readonly string[]).includes(args.status)) {
        throw new Error(`Invalid status '${args.status}'. Expected one of: ${validStatuses.join(", ")}`);
      }
      patchBody.status = args.status as NonNullable<AdminUserPatchBody["status"]>;
    }
    const resolvedId = String(targetId);
    const data = await hubApiCall(`Update account #${targetId}`, () =>
      apiRequest(baseUrl, "patch", "/api/v1/admin/users/{id}", {
        token,
        sudoToken,
        params: { id: resolvedId },
        body: patchBody,
      }),
    );
    console.log(`✅ Updated account #${targetId}:`, data);
    return data;
  }

  const data = await hubApiCall("List accounts", () =>
    apiRequest(baseUrl, "get", "/api/v1/admin/users", {
      token,
      sudoToken,
      ...(args.username ? { query: { q: args.username } } : {}),
    }),
  );
  console.log(`📋 Accounts on ${baseUrl}:`, data);
  return data;
}

export const HubAccounts: CommandModule<object, HubAccountsArgs> = {
  command: "accounts <action> [username]",
  describe: "Manage local and remote accounts (tootctl accounts equivalent: list, modify, prune)",
  builder: (yargs: Argv): Argv<HubAccountsArgs> => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["list", "modify", "prune"],
        describe: "Account operation to execute",
      })
      .positional("username", {
        type: "string",
        describe: "Username to inspect or modify",
      })
      .option("user-id", {
        type: "number",
        describe: "Explicit numeric user ID",
      })
      .option("role", {
        type: "string",
        choices: ["user", "moderator", "auditor", "admin"],
        describe: "Assign staff role",
      })
      .option("status", {
        type: "string",
        choices: ["active", "frozen", "suspended"],
        describe: "Assign account status",
      })
      .option("days", {
        type: "number",
        default: 90,
        describe: "Inactivity window in days when pruning unreferenced remote accounts",
      })
      .option("api-url", {
        alias: "url",
        type: "string",
        default: "http://localhost:3001",
        describe: "Base URL of the hub node",
      })
      .option("token", {
        type: "string",
        describe: "Admin Bearer JWT token (or set MSX_TOKEN)",
      })
      .option("sudo-token", {
        type: "string",
        describe: "Admin step-up sudo token (or set MODELSCRIPT_SUDO_TOKEN)",
      })
      .option("sudo-password", {
        type: "string",
        describe: "Admin password for step-up sudo verification (or set MODELSCRIPT_SUDO_PASSWORD)",
      });
  },
  handler: async (args) => {
    try {
      await runHubAccounts(args);
    } catch (err: unknown) {
      if (!(err instanceof ApiError)) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exitCode = 1;
    }
  },
};

export interface HubDomainsArgs {
  action?: string | undefined;
  domain?: string | undefined;
  tier?: "allow" | "silence" | "suspend" | undefined;
  reason?: string | undefined;
  rejectMedia?: boolean | undefined;
  rejectReports?: boolean | undefined;
  obfuscate?: boolean | undefined;
  apiUrl?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

export async function runHubDomains(args: HubDomainsArgs): Promise<Record<string, unknown>> {
  const { baseUrl, token, sudoToken } = await resolveHubAuthContext(args);

  const action = (args.action || "list").toLowerCase();
  if (action === "list") {
    const data = await hubApiCall("List federation domains", () =>
      apiRequest(baseUrl, "get", "/api/v1/admin/federation/domains", {
        token,
        sudoToken,
      }),
    );
    console.log(`🌐 Federation domain rules:`, data);
    return data;
  }

  if (!args.domain) {
    throw new Error("A domain argument is required for block/silence/allow/purge");
  }
  const domain = args.domain;

  if (action === "purge") {
    const data = await hubApiCall(`Circuit-break domain ${domain}`, () =>
      apiRequest(baseUrl, "post", "/api/v1/admin/federation/circuit-break", {
        token,
        sudoToken,
        body: {
          domain,
          tier: args.tier === "silence" ? "silence" : "suspend",
          reason: args.reason || "Purged via msx hub domains CLI",
        },
      }),
    );
    console.log(`🛑 Circuit-broke and purged domain ${domain}:`, data);
    return data;
  }

  const resolvedTier: "allow" | "silence" | "suspend" =
    action === "allow" ? "allow" : action === "silence" ? "silence" : args.tier || "suspend";

  const data = await hubApiCall(`Update federation policy for ${domain}`, () =>
    apiRequest(baseUrl, "post", "/api/v1/admin/federation/domains", {
      token,
      sudoToken,
      body: {
        domain,
        tier: resolvedTier,
        reason: args.reason,
        rejectMedia: args.rejectMedia,
        rejectReports: args.rejectReports,
        obfuscate: args.obfuscate,
      },
    }),
  );
  console.log(`✅ Updated federation policy for ${domain} (${resolvedTier}):`, data);
  return data;
}

export const HubDomains: CommandModule<object, HubDomainsArgs> = {
  command: "domains <action> [domain]",
  describe: "Manage federation domain policies (list, block, silence, allow, purge)",
  builder: (yargs: Argv): Argv<HubDomainsArgs> => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["list", "block", "silence", "allow", "purge"],
        describe: "Domain policy action",
      })
      .positional("domain", {
        type: "string",
        describe: "Target remote domain hostname",
      })
      .option("tier", {
        type: "string",
        choices: ["allow", "silence", "suspend"],
        describe: "Explicit federation tier",
      })
      .option("reason", {
        type: "string",
        describe: "Public or administrative moderation comment",
      })
      .option("reject-media", {
        type: "boolean",
        describe: "Strip and refuse remote media/artifact attachments from this domain",
      })
      .option("reject-reports", {
        type: "boolean",
        describe: "Ignore incoming ActivityPub Flag reports from this domain",
      })
      .option("obfuscate", {
        type: "boolean",
        describe: "Partially obfuscate domain name on public blocklist",
      })
      .option("api-url", {
        alias: "url",
        type: "string",
        default: "http://localhost:3001",
        describe: "Base URL of the hub node",
      })
      .option("token", {
        type: "string",
        describe: "Admin Bearer JWT token (or set MSX_TOKEN)",
      }) as unknown as Argv<HubDomainsArgs>;
  },
  handler: async (args) => {
    try {
      await runHubDomains(args);
    } catch (err: unknown) {
      if (!(err instanceof ApiError)) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exitCode = 1;
    }
  },
};

export interface HubPruneRemoteArgs {
  days?: number | undefined;
  mediaDays?: number | undefined;
  accountDays?: number | undefined;
  apiUrl?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

export async function runHubPruneRemote(args: HubPruneRemoteArgs): Promise<Record<string, unknown>> {
  const { baseUrl, token, sudoToken } = await resolveHubAuthContext(args);

  const data = await hubApiCall("Prune remote federation cache", () =>
    apiRequest(baseUrl, "post", "/api/v1/admin/federation/prune", {
      token,
      sudoToken,
      body: {
        remoteContentDays: args.days ?? 90,
        mediaCacheDays: args.mediaDays ?? 14,
        remoteAccountDays: args.accountDays ?? 90,
      },
    }),
  );
  console.log(`🧹 Pruned remote federation cache on ${baseUrl}:`, data);
  return data;
}

export const HubPruneRemote: CommandModule<object, HubPruneRemoteArgs> = {
  command: "prune-remote",
  describe:
    "Prune unengaged remote posts, cached remote media, and stale remote actor profiles (tootctl statuses/media remove)",
  builder: (yargs: Argv): Argv<HubPruneRemoteArgs> => {
    return yargs
      .option("days", {
        type: "number",
        default: 90,
        describe: "Retain unengaged remote statuses for N days",
      })
      .option("media-days", {
        type: "number",
        default: 14,
        describe: "Retain cached remote media/artifacts for N days",
      })
      .option("account-days", {
        type: "number",
        default: 90,
        describe: "Retain unreferenced remote accounts for N days",
      })
      .option("api-url", {
        alias: "url",
        type: "string",
        default: "http://localhost:3001",
        describe: "Base URL of the hub node",
      })
      .option("token", {
        type: "string",
        describe: "Admin Bearer JWT token (or set MSX_TOKEN)",
      });
  },
  handler: async (args) => {
    try {
      await runHubPruneRemote(args);
    } catch (err: unknown) {
      if (!(err instanceof ApiError)) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exitCode = 1;
    }
  },
};

export interface HubRelayArgs {
  action?: string | undefined;
  target?: string | undefined;
  apiUrl?: string | undefined;
  url?: string | undefined;
  token?: string | undefined;
  sudoToken?: string | undefined;
  sudoPassword?: string | undefined;
}

export async function runHubRelay(args: HubRelayArgs): Promise<Record<string, unknown>> {
  const { baseUrl, token, sudoToken } = await resolveHubAuthContext(args);

  const action = (args.action || "list").toLowerCase();
  if (action === "list") {
    const data = await hubApiCall("List ActivityPub relays", () =>
      apiRequest(baseUrl, "get", "/api/v1/admin/federation/relays", {
        token,
        sudoToken,
      }),
    );
    console.log(`📡 ActivityPub relays:`, data);
    return data;
  }

  if (action === "add") {
    if (!args.target) throw new Error("Relay inbox URL is required");
    const target = args.target;
    const data = await hubApiCall(`Subscribe to relay ${target}`, () =>
      apiRequest(baseUrl, "post", "/api/v1/admin/federation/relays", {
        token,
        sudoToken,
        body: { inboxUrl: target },
      }),
    );
    console.log(`✅ Subscribed to relay ${target}:`, data);
    return data;
  }

  if (action === "pause" || action === "resume") {
    if (!args.target) throw new Error("Relay ID is required");
    const target = args.target;
    const data = await hubApiCall(`Update relay ${target}`, () =>
      apiRequest(baseUrl, "patch", "/api/v1/admin/federation/relays/{id}", {
        token,
        sudoToken,
        params: { id: target },
        body: { state: action === "pause" ? "paused" : "accepted" },
      }),
    );
    console.log(`✅ Relay ${target} state set to ${action === "pause" ? "paused" : "accepted"}:`, data);
    return data;
  }

  if (action === "remove") {
    if (!args.target) throw new Error("Relay ID is required");
    const target = args.target;
    const data = await hubApiCall(`Remove relay ${target}`, () =>
      apiRequest(baseUrl, "delete", "/api/v1/admin/federation/relays/{id}", {
        token,
        sudoToken,
        params: { id: target },
      }),
    );
    console.log(`🗑️  Removed relay ${target}:`, data);
    return data;
  }

  throw new Error(`Unknown relay action: ${action}`);
}

export const HubRelay: CommandModule<object, HubRelayArgs> = {
  command: "relay <action> [target]",
  describe: "Manage ActivityPub relay subscriptions (list, add, pause, resume, remove)",
  builder: (yargs: Argv): Argv<HubRelayArgs> => {
    return yargs
      .positional("action", {
        type: "string",
        choices: ["list", "add", "pause", "resume", "remove"],
        describe: "Relay operation",
      })
      .positional("target", {
        type: "string",
        describe: "Relay inbox URL (for add) or numeric relay ID (for pause/resume/remove)",
      })
      .option("api-url", {
        alias: "url",
        type: "string",
        default: "http://localhost:3001",
        describe: "Base URL of the hub node",
      })
      .option("token", {
        type: "string",
        describe: "Admin Bearer JWT token (or set MSX_TOKEN)",
      });
  },
  handler: async (args) => {
    try {
      await runHubRelay(args);
    } catch (err: unknown) {
      if (!(err instanceof ApiError)) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exitCode = 1;
    }
  },
};

export const Hub: CommandModule = {
  command: "hub <command>",
  aliases: ["modelscript", "node"],
  describe: "Manage, configure, and inspect ModelScript Network hub nodes",
  builder: (yargs) => {
    return yargs
      .command(HubInit)
      .command(HubStatus)
      .command(HubUpgrade)
      .command(HubAccounts)
      .command(HubDomains)
      .command(HubPruneRemote)
      .command(HubRelay)
      .demandCommand(1, "Please specify a hub command (init, status, upgrade, accounts, domains, prune-remote, relay)");
  },
  handler: () => {},
};
