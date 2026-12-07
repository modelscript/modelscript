// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LibraryDatabase } from "../database.js";
import { isWeakSecret } from "../middleware/auth-middleware.js";
import { logger } from "./logger.js";
import { isPublicDbModeEnabled } from "./public-db-mode.js";
import { resolveTierPreset, type SetupTierPreset } from "./tier-presets.js";

export interface AdminSeedResult {
  created: boolean;
  username: string;
  email: string;
  generatedPassword?: string | undefined;
  presetApplied?: string | undefined;
}

export interface AdminSeedOptions {
  username?: string | undefined;
  email?: string | undefined;
  password?: string | undefined;
  preset?: string | undefined;
  markSetupCompleted?: boolean | undefined;
  createBaselineBackup?: boolean | undefined;
}

/**
 * Ensures an instance administrator exists in the database.
 * If no user with account_type = 'admin' exists, creates one using
 * credentials from parameters or environment variables (ADMIN_INIT_USERNAME / ADMIN_INIT_PASSWORD).
 *
 * If a deployment preset is specified (DEPLOYMENT_PRESET / MSX_SETUP_PRESET / options.preset),
 * applies the tier branding and policies, initialises instance and user cryptographic keys,
 * and marks first-run setup completed so that the wizard is cleanly bypassed.
 */
export async function seedInitialAdmin(
  database: LibraryDatabase,
  options?: AdminSeedOptions,
): Promise<AdminSeedResult> {
  const username = options?.username || process.env["ADMIN_INIT_USERNAME"] || "admin";
  const email = options?.email || process.env["ADMIN_INIT_EMAIL"] || "admin@modelscript.org";
  if (isPublicDbModeEnabled()) {
    return {
      created: false,
      username,
      email,
    };
  }
  const envPassword = options?.password || process.env["ADMIN_INIT_PASSWORD"];
  const nodeEnv = process.env["NODE_ENV"];
  const isTestEnv = nodeEnv === "test";
  const isExplicitLocalDev =
    nodeEnv === "development" &&
    (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true");
  if (
    envPassword &&
    envPassword.trim().length > 0 &&
    !isTestEnv &&
    !isExplicitLocalDev &&
    isWeakSecret(envPassword, 12)
  ) {
    throw new Error(
      "FATAL: ADMIN_INIT_PASSWORD must be a strong password (>= 12 chars, non-placeholder) outside test/local-dev mode.",
    );
  }
  const presetKey = options?.preset || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"];

  if (database.hasAdminUser()) {
    const existingAdmin = database.getUserByUsername(username) || database.getUserByEmail(email);
    if (
      process.env["ADMIN_INIT_FORCE_RESET"] === "true" &&
      envPassword &&
      envPassword.trim().length > 0 &&
      existingAdmin
    ) {
      if (existingAdmin.account_type !== "admin") {
        database.setUserAccountType(existingAdmin.id, "admin");
      }
      const alreadyMatches = existingAdmin.password_hash
        ? await bcrypt.compare(envPassword, existingAdmin.password_hash)
        : false;
      if (!alreadyMatches) {
        const passwordHash = await bcrypt.hash(envPassword, 10);
        database.updatePassword(existingAdmin.id, passwordHash);
        database.logAudit({
          actorId: existingAdmin.id,
          action: "admin_password_synced_from_env",
          resourceType: "user",
          resourceId: existingAdmin.username,
          details: {
            username: existingAdmin.username,
            email: existingAdmin.email,
            note: "Administrator password reset via ADMIN_INIT_FORCE_RESET",
          },
        });
      }
    }
    return {
      created: false,
      username: existingAdmin?.username || username,
      email: existingAdmin?.email || email,
    };
  }

  let generatedPassword: string | undefined;
  let finalPassword = envPassword;

  if (!finalPassword) {
    generatedPassword = crypto.randomBytes(16).toString("hex");
    finalPassword = generatedPassword;
  }

  const passwordHash = await bcrypt.hash(finalPassword, 10);

  let adminUserId: number;

  // If user with this username already exists (e.g. from prior dev seeding), upgrade them to admin
  const existingUser = database.getUserByUsername(username);
  if (existingUser) {
    database.setUserAccountType(existingUser.id, "admin");
    database.updatePassword(existingUser.id, passwordHash);
    adminUserId = existingUser.id;
  } else {
    const createdUser = database.createUser(username, email, passwordHash, {
      accountType: "admin",
      emailVerified: true,
      initialCredits: 1000.0,
      status: "active",
      termsAcceptedAt: new Date().toISOString(),
    });
    adminUserId = createdUser.id;
  }

  database.logAudit({
    actorId: adminUserId,
    action: "admin_user_bootstrapped",
    resourceType: "user",
    resourceId: username,
    details: {
      username,
      email,
      accountType: "admin",
      note: "Initial administrator bootstrapped on system initialization",
    },
  });

  // Ensure instance actor keys and admin RSA federation keys are initialized
  database.getInstanceKeys();
  database.ensureUserRSAKeys(adminUserId);

  // Apply deployment preset if specified
  const preset: SetupTierPreset | undefined = resolveTierPreset(presetKey);
  let presetApplied: string | undefined;

  if (preset) {
    const mergedSettingsPatch: Record<string, unknown> = {
      registrationMode: preset.registrationMode,
      federationMode: preset.federationMode,
      autoQuarantineReportThreshold: preset.autoQuarantineReportThreshold,
      backupRetentionCount: preset.backupRetentionCount,
      instanceName: preset.defaultInstanceName,
      instanceBadge: preset.defaultInstanceBadge,
      docsBaseUrl: preset.defaultDocsBaseUrl,
      showPoweredBy: preset.defaultShowPoweredBy,
    };
    if (preset.waitlistEnabled !== undefined) mergedSettingsPatch["waitlistEnabled"] = preset.waitlistEnabled;
    if (preset.userInvitesEnabled !== undefined) mergedSettingsPatch["userInvitesEnabled"] = preset.userInvitesEnabled;
    if (preset.onboardingWizardEnabled !== undefined)
      mergedSettingsPatch["onboardingWizardEnabled"] = preset.onboardingWizardEnabled;
    if (preset.academicFastTrackEnabled !== undefined)
      mergedSettingsPatch["academicFastTrackEnabled"] = preset.academicFastTrackEnabled;
    if (preset.requireAdmin2FA !== undefined) mergedSettingsPatch["requireAdmin2FA"] = preset.requireAdmin2FA;
    if (email) {
      mergedSettingsPatch["contactEmail"] = email;
      if (preset.registrationMode === "domain_allowlist") {
        const emailDomain = email.split("@")[1]?.trim().toLowerCase();
        if (emailDomain && emailDomain !== "modelscript.org" && emailDomain !== "example.com") {
          mergedSettingsPatch["allowedEmailDomains"] = [emailDomain];
        }
      }
    }

    database.updateInstanceSettings(mergedSettingsPatch, adminUserId);
    presetApplied = preset.id;

    if (preset.federationMode === "open") {
      database.setFeatureFlag("activitypub_federation", true, "admin,beta_tester,user,guest", 100);
    } else if (preset.federationMode === "disabled") {
      database.setFeatureFlag("activitypub_federation", false, "admin", 100);
    }
  }

  // Self-lock setup wizard when bootstrapped with a preset or when explicitly requested
  if (preset || options?.markSetupCompleted !== false) {
    database.markSetupCompleted(adminUserId);
    database.logAudit({
      actorId: adminUserId,
      action: "instance.setup_completed",
      resourceType: "instance_settings",
      resourceId: "setup",
      details: {
        bootstrappedHeadlessly: true,
        preset: preset?.id || "custom_env",
        username,
      },
    });

    if (options?.createBaselineBackup !== false) {
      try {
        database.createHotBackup("first-boot-baseline");
      } catch (err) {
        logger.warn("[AdminSeed] Failed to create first-boot-baseline hot backup:", err);
      }
    }
  }

  return {
    created: true,
    username,
    email,
    ...(generatedPassword ? { generatedPassword } : {}),
    ...(presetApplied ? { presetApplied } : {}),
  };
}

// Support CLI execution
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new LibraryDatabase();
  seedInitialAdmin(db)
    .then((res) => {
      if (res.created) {
        logger.info(`[SeedAdmin] Successfully created initial administrator '${res.username}' (${res.email})`);
        if (res.generatedPassword) {
          const bootstrapFile = process.env["ADMIN_BOOTSTRAP_FILE"]?.trim();
          if (bootstrapFile) {
            const resolvedBootstrap = path.resolve(bootstrapFile);
            fs.mkdirSync(path.dirname(resolvedBootstrap), { recursive: true, mode: 0o700 });
            fs.writeFileSync(resolvedBootstrap, `${res.generatedPassword}\n`, { encoding: "utf8", mode: 0o600 });
            fs.chmodSync(resolvedBootstrap, 0o600);
            logger.info(
              `[SeedAdmin] Initial password was auto-generated and written to '${resolvedBootstrap}' (mode 0600).`,
            );
          } else {
            logger.warn(
              `[SeedAdmin] Initial password was auto-generated because ADMIN_INIT_PASSWORD was not set (redacted from stdout). Set ADMIN_INIT_PASSWORD or ADMIN_BOOTSTRAP_FILE on a fresh database.`,
            );
          }
        }
      } else {
        logger.info("[SeedAdmin] Administrator user already exists. No action taken.");
      }
      process.exit(0);
    })
    .catch((err) => {
      logger.error("[SeedAdmin] Error bootstrapping admin:", err);
      process.exit(1);
    });
}
