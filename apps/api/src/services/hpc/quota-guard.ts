// SPDX-License-Identifier: AGPL-3.0-or-later

import type express from "express";
import jwt from "jsonwebtoken";
import type { LibraryDatabase } from "../../database.js";
import { JWT_SECRET, isAccountBlocked } from "../../middleware/auth-middleware.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { calculateCostCredits, getComputeProfile } from "./compute-profiles.js";
import { defaultGitHubSponsorsQuotaService } from "./github-sponsors-quota.js";
import type { ComputeProfile, HpcResourceSpec } from "./hpc-types.js";

export const HARD_LIMITS = {
  MAX_JOB_WALL_CLOCK_MINUTES: 240,
  DEFAULT_WALL_CLOCK_MINUTES: 30,
  MAX_JOB_CPUS: 64,
  MAX_JOB_MEMORY_MB: 262144, // 256 GB
};

export interface QuotaCheckResult {
  allowed: boolean;
  userBalance: number;
  estimatedCost: number;
  reason?: string | undefined;
  profileId: string;
}

/**
 * Validates that requested compute resources adhere to tier and system hard limits.
 */
export function validateResourceLimits(
  resources: HpcResourceSpec,
  profile?: ComputeProfile,
): { valid: boolean; reason?: string | undefined } {
  const effectiveProfile = profile || getComputeProfile();
  const maxTime = effectiveProfile.maxWallClockMinutes ?? HARD_LIMITS.DEFAULT_WALL_CLOCK_MINUTES;

  if (
    resources.timeLimitMinutes !== undefined &&
    (!Number.isFinite(resources.timeLimitMinutes) || resources.timeLimitMinutes <= 0)
  ) {
    return { valid: false, reason: "Invalid requested time limit." };
  }

  if (resources.timeLimitMinutes && resources.timeLimitMinutes > maxTime) {
    return {
      valid: false,
      reason: `Requested time limit of ${resources.timeLimitMinutes}m exceeds profile '${effectiveProfile.name}' ceiling of ${maxTime}m.`,
    };
  }

  const nodes = resources.nodes ?? 1;
  const tasksPerNode = resources.tasksPerNode ?? 1;
  const cpusPerTask = resources.cpusPerTask ?? effectiveProfile.cpus;
  if (
    !Number.isFinite(nodes) ||
    nodes < 1 ||
    !Number.isFinite(tasksPerNode) ||
    tasksPerNode < 1 ||
    !Number.isFinite(cpusPerTask) ||
    cpusPerTask < 1
  ) {
    return { valid: false, reason: "Invalid CPU/node resource specification." };
  }
  const totalCores = nodes * tasksPerNode * cpusPerTask;

  if (totalCores > HARD_LIMITS.MAX_JOB_CPUS) {
    return {
      valid: false,
      reason: `Requested ${totalCores} total CPU cores exceeds hard platform ceiling of ${HARD_LIMITS.MAX_JOB_CPUS} cores.`,
    };
  }

  const memoryMb = resources.memoryMb ?? effectiveProfile.memoryMb;
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
    return { valid: false, reason: "Invalid memory resource specification." };
  }
  if (memoryMb > HARD_LIMITS.MAX_JOB_MEMORY_MB) {
    return {
      valid: false,
      reason: `Requested ${memoryMb}MB RAM exceeds hard platform ceiling of ${HARD_LIMITS.MAX_JOB_MEMORY_MB}MB.`,
    };
  }

  return { valid: true };
}

/**
 * Calculates the maximum execution duration in seconds that a user balance can sustain.
 */
export function calculateMaxAffordableDurationSeconds(userBalance: number, costCreditsPerHour: number): number {
  if (userBalance <= 0 || costCreditsPerHour <= 0) return 0;
  return Math.floor((userBalance / costCreditsPerHour) * 3600);
}

/**
 * Monitors credit drain for an active job against the user wallet, preventing negative balances.
 */
export function checkJobWalletDrain(
  userId: number,
  database: LibraryDatabase,
  elapsedSeconds: number,
  profile: ComputeProfile,
  orgId?: number | null,
): { hasBalance: boolean; remainingCredits: number; currentCost: number } {
  if (isPublicDbModeEnabled()) {
    const maxWallSeconds = (profile.maxWallClockMinutes ?? HARD_LIMITS.DEFAULT_WALL_CLOCK_MINUTES) * 60;
    return {
      hasBalance: elapsedSeconds <= maxWallSeconds,
      remainingCredits: Math.max(0, Math.round((maxWallSeconds - elapsedSeconds) * 100) / 100),
      currentCost: 0,
    };
  }
  const currentCost = calculateCostCredits(elapsedSeconds, profile);
  const userBalance = orgId ? database.getOrgBalance(orgId) : database.getUserBalance(userId);
  const remainingCredits = Math.round((userBalance - currentCost) * 100) / 100;

  return {
    hasBalance: remainingCredits >= 0,
    remainingCredits,
    currentCost,
  };
}

/**
 * Checks whether a user has sufficient credits in their wallet to run a job with the specified profile.
 *
 * @param userId - ID of the user submitting the job
 * @param profileId - Selected compute profile ID (e.g. 'standard', 'high-memory')
 * @param database - Database instance
 * @param estimatedHours - Minimum estimated compute duration (default: 3 minutes = 0.05 hr)
 */
export function checkComputeQuota(
  userId: number,
  profileId: string | undefined,
  database: LibraryDatabase,
  estimatedHours: number = 0.05,
  orgId?: number | null,
): QuotaCheckResult {
  const profile = getComputeProfile(profileId);
  if (isPublicDbModeEnabled()) {
    return defaultGitHubSponsorsQuotaService.evaluateComputeQuota(userId, profile, database, estimatedHours);
  }
  const effectiveBalance = orgId ? database.getOrgBalance(orgId) : database.getUserBalance(userId);
  const minRequired = profile.costCreditsPerHour * estimatedHours;

  if (effectiveBalance < minRequired) {
    return {
      allowed: false,
      userBalance: effectiveBalance,
      estimatedCost: minRequired,
      reason: `Insufficient compute credits. Requires at least ${minRequired.toFixed(1)} cr to dispatch a '${profile.name}' job. Current ${orgId ? "organization " : ""}balance is ${effectiveBalance.toFixed(1)} cr.`,
      profileId: profile.id,
    };
  }

  return {
    allowed: true,
    userBalance: effectiveBalance,
    estimatedCost: minRequired,
    profileId: profile.id,
  };
}

/**
 * Resolves the authenticated user ID from an Express request,
 * falling back to the primary dev user only in test environments.
 */
export function resolveRequestUserId(req: express.Request, database: LibraryDatabase): number | null {
  const reqAny = req as { user?: { id?: number | undefined } | undefined; userId?: number | undefined };
  if (reqAny.user?.id) {
    return reqAny.user.id;
  }
  if (reqAny.userId) {
    return reqAny.userId;
  }

  const verifyCandidateToken = (token: string): number | null => {
    try {
      const secret = process.env["JWT_SECRET"] || JWT_SECRET;
      const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] }) as {
        id?: number;
        scope?: string;
        purpose?: string;
        tokenVersion?: number;
      };
      if (!decoded?.id || decoded.scope === "2fa_challenge" || decoded.purpose === "2fa_challenge") {
        return null;
      }
      const user = database.getUserById(decoded.id);
      if (user) {
        if (isAccountBlocked(user.status)) return null;
        if ((decoded.tokenVersion ?? 1) !== (user.token_version ?? 1)) return null;
        return user.id;
      }
      if (process.env["NODE_ENV"] === "test") {
        return decoded.id;
      }
    } catch {
      // Invalid or expired JWT token; fall through to anonymous
    }
    return null;
  };

  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const resolved = verifyCandidateToken(authHeader.slice(7).trim());
    if (resolved !== null) return resolved;
  }

  const cookieHeader = req.headers?.cookie || "";
  const cookieMatch = cookieHeader.match(/(?:^|;\s*)modelscript_token=([^;]+)/);
  if (cookieMatch?.[1]) {
    try {
      const resolved = verifyCandidateToken(decodeURIComponent(cookieMatch[1]));
      if (resolved !== null) return resolved;
    } catch {
      // Malformed URL encoding in auth cookie; ignore and continue
    }
  }

  if (process.env["NODE_ENV"] !== "test") {
    return null;
  }

  // Fallback to dev user in test environments
  const devUser = database.getUserByUsername("dev");
  if (devUser) {
    return devUser.id;
  }

  return 1;
}
