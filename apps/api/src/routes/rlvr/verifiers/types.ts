// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared TypeScript types for RLVR router discovery, cards, catalog queries, and evaluation context.
 */

import type { evaluateRlvrSubmission } from "@modelscript/ml";
import type {
  ModelScriptManifest,
  RlvrCiBadgeTier,
  RlvrEpisodeMode,
  RlvrEpisodeSpec,
  RlvrModality,
  RlvrProceduralParamSpec,
  RlvrSandboxSpec,
} from "@modelscript/runtime";
import type { RlvrPublishCiReport } from "../../../services/rlvr-publish-ci.js";
import type {
  RlvrCertificateSigner,
  RlvrHubStore,
  RlvrLeaderboardEntry,
  RlvrSqliteDatabaseLike,
  RlvrStoredCertificate,
} from "../../../services/rlvr-store.js";
import type { RlvrSigningKeyPair } from "../rlvr-certificates.js";

export interface RlvrEnvironmentCard {
  envId: string;
  org: string;
  slug: string;
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  languages: string[];
  modality: RlvrModality;
  episodeMode: RlvrEpisodeMode;
  procedural: boolean;
  sealedEval: boolean;
  ciBadge: RlvrCiBadgeTier;
  passed: boolean;
  p50Ms: number;
  p95Ms: number;
  manifestSha256: string;
  episode?: RlvrEpisodeSpec | undefined;
  sandbox?: RlvrSandboxSpec | undefined;
  publicParams?: Record<string, RlvrProceduralParamSpec> | undefined;
  publicFiles: string[];
  editableFiles: string[];
  redactedManifest: ModelScriptManifest;
  leaderboardCount: number;
}

export interface RlvrRouterOptions {
  /** Override root directory scanned for `rlvr-*` example environments. */
  examplesRoot?: string | undefined;
  /** Optional storage/artifacts root scanned for published `.modelscript/rlvr-card.json` artifacts. */
  storageDataDir?: string | undefined;
  /** Additional explicit environment directories to include. */
  extraEnvDirs?: string[] | undefined;
  /** Optional Ed25519 signing keypair override (otherwise loaded from env/storage or generated). */
  signingKeyPair?: RlvrSigningKeyPair | undefined;
  /** Optional SQLite database handle (e.g. `LibraryDatabase.db`) for durable RLVR persistence. */
  database?: RlvrSqliteDatabaseLike | undefined;
}

export interface DiscoveredRlvrEnv {
  envId: string;
  org: string;
  slug: string;
  dirName: string;
  libraryPath: string | null;
  report: RlvrPublishCiReport;
  cardBase: Omit<RlvrEnvironmentCard, "leaderboardCount">;
  normalizedManifest: ModelScriptManifest | null;
  workspaceFiles: Record<string, string> | null;
}

export interface RlvrRouterContext {
  hubStore: RlvrHubStore;
  signer: RlvrCertificateSigner;
  globalLeaderboard: RlvrLeaderboardEntry[];
  recordCertifiedLeaderboardEntry: (entry: RlvrLeaderboardEntry, certRecord?: RlvrStoredCertificate) => void;
  getEnvironments: () => Promise<DiscoveredRlvrEnv[]>;
  toPublicCard: (env: DiscoveredRlvrEnv) => RlvrEnvironmentCard;
  evaluateAgainstEnv: (
    env: DiscoveredRlvrEnv,
    seed: number,
    submission: unknown,
  ) => Promise<{
    submissionFiles: Record<string, string>;
    verification: Awaited<ReturnType<typeof evaluateRlvrSubmission>>;
  }>;
}

export interface BenchmarkCatalogQuery {
  split?: string | undefined;
  difficulty?: string | undefined;
  dialect?: string | undefined;
  family?: string | undefined;
  envId?: string | undefined;
  includeAll: boolean;
  offset: number;
  limit?: number | undefined;
}
