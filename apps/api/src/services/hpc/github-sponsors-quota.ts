// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import { logger } from "../../util/logger.js";
import type { ComputeProfile } from "./hpc-types.js";
import type { QuotaCheckResult } from "./quota-guard.js";

export interface SponsorComputeTier {
  id: string;
  name: string;
  minMonthlyDollars: number;
  monthlyCpuSeconds: number;
  monthlyGpuSeconds: number;
  maxConcurrentJobs: number;
  allowGpu: boolean;
}

export interface MonthlySponsorUsage {
  activeJobs: number;
  cpuSecondsUsed: number;
  gpuSecondsUsed: number;
}

export const DEFAULT_SPONSOR_COMPUTE_TIERS: readonly SponsorComputeTier[] = [
  {
    id: "free",
    name: "Free (Browser WASM Only)",
    minMonthlyDollars: 0,
    monthlyCpuSeconds: 0,
    monthlyGpuSeconds: 0,
    maxConcurrentJobs: 0,
    allowGpu: false,
  },
  {
    id: "starter",
    name: "Verified Starter ($1+/mo)",
    minMonthlyDollars: 1,
    monthlyCpuSeconds: 1800, // 30 CPU-minutes/month
    monthlyGpuSeconds: 0,
    maxConcurrentJobs: 1,
    allowGpu: false,
  },
  {
    id: "supporter",
    name: "Supporter ($10+/mo)",
    minMonthlyDollars: 10,
    monthlyCpuSeconds: 36000, // 10 CPU-hours/month
    monthlyGpuSeconds: 0,
    maxConcurrentJobs: 2,
    allowGpu: false,
  },
  {
    id: "pro",
    name: "Pro ($50+/mo)",
    minMonthlyDollars: 50,
    monthlyCpuSeconds: 180000, // 50 CPU-hours/month
    monthlyGpuSeconds: 18000, // 5 GPU-hours/month
    maxConcurrentJobs: 4,
    allowGpu: true,
  },
  {
    id: "lab",
    name: "Lab / Organization ($250+/mo)",
    minMonthlyDollars: 250,
    monthlyCpuSeconds: 900000, // 250 CPU-hours/month
    monthlyGpuSeconds: 90000, // 25 GPU-hours/month
    maxConcurrentJobs: 8,
    allowGpu: true,
  },
] as const;

function parseConfiguredTiers(): SponsorComputeTier[] {
  const raw = process.env["MSX_SPONSOR_TIERS_JSON"]?.trim();
  if (!raw) {
    return [...DEFAULT_SPONSOR_COMPUTE_TIERS];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [...DEFAULT_SPONSOR_COMPUTE_TIERS];
    }
    const valid = parsed
      .filter((item): item is SponsorComputeTier => {
        if (!item || typeof item !== "object") return false;
        const t = item as Partial<SponsorComputeTier>;
        return (
          typeof t.id === "string" &&
          typeof t.name === "string" &&
          typeof t.minMonthlyDollars === "number" &&
          typeof t.monthlyCpuSeconds === "number" &&
          typeof t.monthlyGpuSeconds === "number" &&
          typeof t.maxConcurrentJobs === "number" &&
          typeof t.allowGpu === "boolean"
        );
      })
      .sort((a, b) => a.minMonthlyDollars - b.minMonthlyDollars);
    return valid.length > 0 ? valid : [...DEFAULT_SPONSOR_COMPUTE_TIERS];
  } catch {
    return [...DEFAULT_SPONSOR_COMPUTE_TIERS];
  }
}

interface GraphQlSponsorshipNode {
  isActive?: boolean | null;
  tier?: {
    monthlyPriceInDollars?: number | null;
  } | null;
  sponsorEntity?: {
    databaseId?: number | null;
    id?: string | null;
    login?: string | null;
  } | null;
}

interface GraphQlSponsorsResponse {
  data?: {
    repositoryOwner?: {
      sponsorshipsAsMaintainer?: {
        pageInfo?: {
          hasNextPage?: boolean;
          endCursor?: string | null;
        } | null;
        nodes?: Array<GraphQlSponsorshipNode | null> | null;
      } | null;
    } | null;
  } | null;
  errors?: Array<{ message?: string }> | null;
}

const SPONSORS_GRAPHQL_QUERY = `
  query MaintainerSponsors($login: String!, $cursor: String) {
    repositoryOwner(login: $login) {
      ... on Sponsorable {
        sponsorshipsAsMaintainer(first: 100, after: $cursor, includePrivate: true, activeOnly: true) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            isActive
            tier {
              monthlyPriceInDollars
            }
            sponsorEntity {
              ... on User {
                databaseId
                id
                login
              }
              ... on Organization {
                databaseId
                id
                login
              }
            }
          }
        }
      }
    }
  }
`;

export class GitHubSponsorsQuotaService {
  #sponsorsById = new Map<string, number>();
  #sponsorsByLogin = new Map<string, number>();
  #lastSyncAt: string | null = null;

  get lastSyncAt(): string | null {
    return this.#lastSyncAt;
  }

  get sponsorCount(): number {
    return this.#sponsorsById.size;
  }

  getTiers(): SponsorComputeTier[] {
    return parseConfiguredTiers();
  }

  setSponsorForTest(providerUserId: string, monthlyDollars: number | null, login?: string): void {
    const cleanId = String(providerUserId).trim();
    const cleanLogin = login ? login.trim().toLowerCase() : undefined;
    if (monthlyDollars === null || monthlyDollars <= 0) {
      this.#sponsorsById.delete(cleanId);
      if (cleanLogin) this.#sponsorsByLogin.delete(cleanLogin);
      return;
    }
    this.#sponsorsById.set(cleanId, monthlyDollars);
    if (cleanLogin) this.#sponsorsByLogin.set(cleanLogin, monthlyDollars);
  }

  clearSponsorsForTest(): void {
    this.#sponsorsById.clear();
    this.#sponsorsByLogin.clear();
    this.#lastSyncAt = null;
  }

  resolveTierForMonthlyDollars(monthlyDollars: number): SponsorComputeTier {
    const tiers = this.getTiers().sort((a, b) => a.minMonthlyDollars - b.minMonthlyDollars);
    let matched = tiers[0] ?? DEFAULT_SPONSOR_COMPUTE_TIERS[0]!;
    for (const tier of tiers) {
      if (monthlyDollars >= tier.minMonthlyDollars) {
        matched = tier;
      }
    }
    return matched;
  }

  getUserSponsorDollars(database: LibraryDatabase, userId: number): number {
    const githubAccount = database.getOAuthAccountByUserId(userId, "github");
    if (githubAccount?.provider_user_id) {
      const byId = this.#sponsorsById.get(String(githubAccount.provider_user_id).trim());
      if (byId !== undefined && byId > 0) {
        return byId;
      }
    }
    const user = database.getUserById(userId);
    if (user?.username) {
      const byLogin = this.#sponsorsByLogin.get(user.username.trim().toLowerCase());
      if (byLogin !== undefined && byLogin > 0 && githubAccount) {
        return byLogin;
      }
    }
    return 0;
  }

  getUserTier(database: LibraryDatabase, userId: number): { monthlyDollars: number; tier: SponsorComputeTier } {
    const monthlyDollars = this.getUserSponsorDollars(database, userId);
    return {
      monthlyDollars,
      tier: this.resolveTierForMonthlyDollars(monthlyDollars),
    };
  }

  getMonthlyUsageFromJobs(database: LibraryDatabase, userId: number): MonthlySponsorUsage {
    const activeRow = database.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM jobs
         WHERE user_id = ?
           AND UPPER(status) IN ('PENDING', 'QUEUED', 'RUNNING')`,
      )
      .get(userId) as { cnt?: number } | undefined;

    const usageRow = database.db
      .prepare(
        `SELECT COALESCE(SUM(cpu_seconds), 0) AS cpu_seconds,
                COALESCE(SUM(gpu_seconds), 0) AS gpu_seconds
         FROM jobs
         WHERE user_id = ?
           AND strftime('%Y-%m', COALESCE(started_at, datetime('now'))) = strftime('%Y-%m', 'now')`,
      )
      .get(userId) as { cpu_seconds?: number; gpu_seconds?: number } | undefined;

    return {
      activeJobs: Number(activeRow?.cnt ?? 0),
      cpuSecondsUsed: Number(usageRow?.cpu_seconds ?? 0),
      gpuSecondsUsed: Number(usageRow?.gpu_seconds ?? 0),
    };
  }

  evaluateComputeQuota(
    userId: number,
    profile: ComputeProfile,
    database: LibraryDatabase,
    estimatedHours: number = 0.05,
  ): QuotaCheckResult {
    const sponsorsUrl = process.env["MSX_SPONSORS_URL"]?.trim() || "https://github.com/sponsors/modelscript";
    const { tier } = this.getUserTier(database, userId);
    const usage = this.getMonthlyUsageFromJobs(database, userId);
    const remainingCpuHours = Math.max(
      0,
      Math.round(((tier.monthlyCpuSeconds - usage.cpuSecondsUsed) / 3600) * 100) / 100,
    );
    const estimatedSeconds = Math.max(0, estimatedHours * 3600);
    const estimatedCpuSeconds =
      estimatedSeconds * Math.max(1, profile.cpus * (profile.tasksPerNode ?? 1) * (profile.nodes ?? 1));
    const estimatedGpuSeconds = (profile.gpus ?? 0) > 0 ? estimatedSeconds * (profile.gpus ?? 0) : 0;

    if (tier.monthlyCpuSeconds <= 0 || tier.maxConcurrentJobs <= 0) {
      return {
        allowed: false,
        userBalance: 0,
        estimatedCost: Math.round((estimatedCpuSeconds / 3600) * 100) / 100,
        reason: `Cloud HPC compute is available exclusively to GitHub Sponsors ($1+/mo) to prevent free-tier abuse. Use client-side browser WASM simulation for free, or sponsor at ${sponsorsUrl}.`,
        profileId: profile.id,
      };
    }

    if ((profile.gpus ?? 0) > 0 && !tier.allowGpu) {
      return {
        allowed: false,
        userBalance: remainingCpuHours,
        estimatedCost: Math.round((estimatedCpuSeconds / 3600) * 100) / 100,
        reason: `GPU compute profile '${profile.name}' requires a Pro ($50+/mo) or Lab GitHub Sponsors tier. Current tier: '${tier.name}'.`,
        profileId: profile.id,
      };
    }

    if (usage.activeJobs >= tier.maxConcurrentJobs) {
      return {
        allowed: false,
        userBalance: remainingCpuHours,
        estimatedCost: Math.round((estimatedCpuSeconds / 3600) * 100) / 100,
        reason: `Concurrent HPC job limit reached (${usage.activeJobs}/${tier.maxConcurrentJobs} active) for Sponsor tier '${tier.name}'.`,
        profileId: profile.id,
      };
    }

    const remainingCpuSeconds = tier.monthlyCpuSeconds - usage.cpuSecondsUsed;
    if (remainingCpuSeconds <= 0 || remainingCpuSeconds < estimatedCpuSeconds) {
      return {
        allowed: false,
        userBalance: remainingCpuHours,
        estimatedCost: Math.round((estimatedCpuSeconds / 3600) * 100) / 100,
        reason: `Monthly CPU quota exhausted for Sponsor tier '${tier.name}' (${remainingCpuHours.toFixed(2)} CPU-hrs remaining). Upgrade your GitHub Sponsorship at ${sponsorsUrl} or run client-side WASM simulation.`,
        profileId: profile.id,
      };
    }

    if (estimatedGpuSeconds > 0) {
      const remainingGpuSeconds = tier.monthlyGpuSeconds - usage.gpuSecondsUsed;
      if (remainingGpuSeconds <= 0 || remainingGpuSeconds < estimatedGpuSeconds) {
        const remainingGpuHours = Math.max(0, Math.round((remainingGpuSeconds / 3600) * 100) / 100);
        return {
          allowed: false,
          userBalance: remainingCpuHours,
          estimatedCost: Math.round((estimatedGpuSeconds / 3600) * 100) / 100,
          reason: `Monthly GPU quota exhausted for Sponsor tier '${tier.name}' (${remainingGpuHours.toFixed(2)} GPU-hrs remaining). Upgrade at ${sponsorsUrl}.`,
          profileId: profile.id,
        };
      }
    }

    return {
      allowed: true,
      userBalance: remainingCpuHours,
      estimatedCost: Math.round((estimatedCpuSeconds / 3600) * 100) / 100,
      profileId: profile.id,
    };
  }

  verifyWebhookSignature(rawBody: Buffer | string, signatureHeader: string | undefined, secret: string): boolean {
    if (!signatureHeader || !secret) return false;
    const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    const sigBuf = Buffer.from(signatureHeader.trim(), "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  }

  applyWebhookEvent(payload: Record<string, unknown>): { handled: boolean; action: string } {
    const action = typeof payload["action"] === "string" ? payload["action"] : "unknown";
    const sponsorship = payload["sponsorship"] as Record<string, unknown> | undefined;
    if (!sponsorship || typeof sponsorship !== "object") {
      return { handled: false, action };
    }

    const sponsor = sponsorship["sponsor"] as Record<string, unknown> | undefined;
    const tier = sponsorship["tier"] as Record<string, unknown> | undefined;
    const rawId = sponsor?.["id"];
    const sponsorId = typeof rawId === "number" || typeof rawId === "string" ? String(rawId).trim() : "";
    const sponsorLogin = typeof sponsor?.["login"] === "string" ? sponsor["login"].trim().toLowerCase() : "";
    const rawDollars = tier?.["monthly_price_in_dollars"];
    const monthlyDollars = typeof rawDollars === "number" && Number.isFinite(rawDollars) ? rawDollars : 0;

    if (action === "pending_cancellation" || action === "pending_tier_change") {
      return { handled: true, action };
    }

    if (action === "cancelled") {
      if (sponsorId) this.#sponsorsById.delete(sponsorId);
      if (sponsorLogin) this.#sponsorsByLogin.delete(sponsorLogin);
      return { handled: true, action };
    }

    if (action === "created" || action === "tier_changed" || action === "edited") {
      if (monthlyDollars > 0) {
        if (sponsorId) this.#sponsorsById.set(sponsorId, monthlyDollars);
        if (sponsorLogin) this.#sponsorsByLogin.set(sponsorLogin, monthlyDollars);
      } else {
        if (sponsorId) this.#sponsorsById.delete(sponsorId);
        if (sponsorLogin) this.#sponsorsByLogin.delete(sponsorLogin);
      }
      return { handled: true, action };
    }

    return { handled: false, action };
  }

  async syncFromGitHub(
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ ok: boolean; sponsorCount: number; error?: string }> {
    const token = process.env["GITHUB_SPONSORS_TOKEN"]?.trim();
    const login = process.env["GITHUB_SPONSORS_LOGIN"]?.trim() || "modelscript";
    if (!token) {
      return { ok: false, sponsorCount: this.#sponsorsById.size, error: "GITHUB_SPONSORS_TOKEN not configured" };
    }

    const nextById = new Map<string, number>();
    const nextByLogin = new Map<string, number>();
    let cursor: string | null = null;

    try {
      for (let page = 0; page < 20; page++) {
        const res = await fetchImpl("https://api.github.com/graphql", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "User-Agent": "ModelScript-Sponsors-Quota-Sync",
          },
          body: JSON.stringify({
            query: SPONSORS_GRAPHQL_QUERY,
            variables: { login, cursor },
          }),
        });

        if (!res.ok) {
          throw new Error(`GitHub GraphQL HTTP ${res.status}`);
        }

        const json = (await res.json()) as GraphQlSponsorsResponse;
        if (Array.isArray(json.errors) && json.errors.length > 0) {
          throw new Error(json.errors.map((e) => e.message || "GraphQL error").join("; "));
        }

        const conn = json.data?.repositoryOwner?.sponsorshipsAsMaintainer;
        const nodes = conn?.nodes ?? [];
        for (const node of nodes) {
          if (!node || node.isActive === false) continue;
          const dollars = Number(node.tier?.monthlyPriceInDollars ?? 0);
          if (!Number.isFinite(dollars) || dollars <= 0) continue;
          const dbId = node.sponsorEntity?.databaseId;
          const nodeLogin = node.sponsorEntity?.login?.trim().toLowerCase();
          if (typeof dbId === "number" && Number.isFinite(dbId)) {
            nextById.set(String(dbId), dollars);
          }
          if (nodeLogin) {
            nextByLogin.set(nodeLogin, dollars);
          }
        }

        const hasNext = Boolean(conn?.pageInfo?.hasNextPage);
        cursor = conn?.pageInfo?.endCursor ?? null;
        if (!hasNext || !cursor) break;
      }

      // Atomic swap — stale-while-revalidate preserves prior map if any error was thrown above
      this.#sponsorsById = nextById;
      this.#sponsorsByLogin = nextByLogin;
      this.#lastSyncAt = new Date().toISOString();
      return { ok: true, sponsorCount: this.#sponsorsById.size };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("[GitHubSponsorsQuota] Sync failed (preserving cached sponsor map)", { error: message });
      return { ok: false, sponsorCount: this.#sponsorsById.size, error: message };
    }
  }
}

export const defaultGitHubSponsorsQuotaService = new GitHubSponsorsQuotaService();
