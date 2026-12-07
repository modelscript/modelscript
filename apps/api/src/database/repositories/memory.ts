// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TenantScope } from "@modelscript/runtime";
import { BaseRepository } from "./base.js";

export type ExtendedDatasetKind = "dataset-pretrain" | "dataset-posttrain" | "training-recipe" | "memory-shard";

export interface ShardDbRow {
  shard_id: string;
  recipe_name: string;
  recipe_version: string;
  dataset_kind: ExtendedDatasetKind;
  dialect: string;
  m_min: number;
  m_max: number;
  example_count: number;
  storage_path: string;
  byte_size: number;
  tenant_scope: TenantScope;
  space_id?: string | null;
  provenance_json: string;
  created_at: string;
}

export interface MemoryShardManifestDbRow {
  shard_id: string;
  recipe_name: string;
  recipe_version: string;
  dataset_kind: "memory-shard";
  dialect: string;
  origin_node: string;
  signer_pubkey: string;
  memory_contract_json: string;
  ai_governance_json: string;
  example_count: number;
  byte_size: number;
  tenant_scope: TenantScope;
  space_id?: string | null;
  provenance_json: string;
  created_at: string;
}

export interface ShardProvenanceRow {
  shard_id: string;
  provenance_json: string;
}

export interface AttestationCountSummary {
  independentReproductions: number;
  totalAttestations: number;
}

export interface ProvenanceNodeAuthorRow {
  cid: string;
  author_user_id: number | null;
}

export interface UpsertFederatedMemoryShardManifestInput {
  shardId: string;
  recipeName: string;
  recipeVersion: string;
  originNode: string;
  signerPubkey: string;
  memoryContractJson: string;
  aiGovernanceJson: string;
  provenanceJson: string;
}

export interface MemoryShardManifestFilter {
  includePrivate?: boolean | undefined;
  recipeName?: string | undefined;
  dialect?: string | undefined;
  spaceId?: string | undefined;
}

export interface CompiledDatasetShardFilter {
  includePrivate?: boolean | undefined;
  recipeName?: string | undefined;
  dialect?: string | undefined;
  datasetKind?: string | undefined;
  spaceId?: string | undefined;
  orderBy?: "m_min_asc_created_desc" | "created_desc" | undefined;
}

export interface UpsertCompiledDatasetShardInput {
  shardId: string;
  recipeName: string;
  recipeVersion: string;
  datasetKind: ExtendedDatasetKind;
  dialect: string;
  mMin: number;
  mMax: number;
  exampleCount: number;
  storagePath: string;
  byteSize: number;
  tenantScope: TenantScope;
  spaceId?: string | null | undefined;
  provenanceJson: string;
}

export interface UpsertMemoryShardManifestInput {
  shardId: string;
  recipeName: string;
  recipeVersion: string;
  dialect: string;
  originNode: string;
  signerPubkey: string;
  memoryContractJson: string;
  aiGovernanceJson: string;
  exampleCount: number;
  byteSize: number;
  tenantScope: TenantScope;
  spaceId?: string | null | undefined;
  provenanceJson: string;
}

export interface InsertVerificationAttestationInput {
  targetReleaseId: string;
  manifestCid: string;
  verifierNode: string;
  verifierPubkey: string;
  gate1: boolean;
  gate2: boolean;
  gate3: boolean;
  gate4: boolean;
  allGatesPassed: boolean;
  verifiedAtIso: string;
  proofJson: string | null;
}

export class MemoryRepository extends BaseRepository {
  #schemaReady = false;

  ensureSchema(): void {
    if (this.#schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_shard_manifests (
        shard_id TEXT PRIMARY KEY,
        recipe_name TEXT NOT NULL,
        recipe_version TEXT NOT NULL DEFAULT '0.1.0',
        dataset_kind TEXT NOT NULL DEFAULT 'memory-shard',
        dialect TEXT NOT NULL DEFAULT 'polyglot',
        origin_node TEXT NOT NULL DEFAULT 'local',
        signer_pubkey TEXT NOT NULL DEFAULT '',
        memory_contract_json TEXT NOT NULL,
        ai_governance_json TEXT NOT NULL,
        example_count INTEGER NOT NULL DEFAULT 0,
        byte_size INTEGER NOT NULL DEFAULT 0,
        tenant_scope TEXT NOT NULL DEFAULT 'public',
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_memory_shard_manifests_name ON memory_shard_manifests(recipe_name, recipe_version);

      CREATE TABLE IF NOT EXISTS federated_verification_attestations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_release_id TEXT NOT NULL,
        manifest_cid TEXT NOT NULL,
        verifier_node TEXT NOT NULL,
        verifier_pubkey TEXT NOT NULL,
        gate1 INTEGER NOT NULL DEFAULT 0,
        gate2 INTEGER NOT NULL DEFAULT 0,
        gate3 INTEGER NOT NULL DEFAULT 0,
        gate4 INTEGER NOT NULL DEFAULT 0,
        all_gates_passed INTEGER NOT NULL DEFAULT 0,
        verified_at_iso TEXT NOT NULL,
        proof_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(target_release_id, verifier_node, verifier_pubkey)
      );
      CREATE INDEX IF NOT EXISTS idx_fed_attest_release ON federated_verification_attestations(target_release_id);
      CREATE INDEX IF NOT EXISTS idx_fed_attest_cid ON federated_verification_attestations(manifest_cid);
    `);
    this.#schemaReady = true;
  }

  listMemoryShardManifests(filter?: MemoryShardManifestFilter): MemoryShardManifestDbRow[] {
    this.ensureSchema();
    if (!filter) {
      return this.all<MemoryShardManifestDbRow>(`SELECT * FROM memory_shard_manifests ORDER BY created_at DESC`);
    }

    const where: string[] = filter.includePrivate ? [] : ["tenant_scope = 'public'"];
    const params: unknown[] = [];
    if (filter.recipeName) {
      where.push("recipe_name = ?");
      params.push(filter.recipeName);
    }
    if (filter.dialect) {
      where.push("dialect = ?");
      params.push(filter.dialect);
    }
    if (filter.spaceId) {
      where.push("space_id = ?");
      params.push(filter.spaceId);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.all<MemoryShardManifestDbRow>(
      `SELECT * FROM memory_shard_manifests ${whereClause} ORDER BY created_at DESC`,
      ...params,
    );
  }

  upsertCompiledDatasetShard(input: UpsertCompiledDatasetShardInput): void {
    this.run(
      `INSERT INTO compiled_dataset_shards (
        shard_id, recipe_name, recipe_version, dataset_kind, dialect,
        m_min, m_max, example_count, storage_path, byte_size, tenant_scope, space_id, provenance_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shard_id) DO UPDATE SET
        recipe_name = excluded.recipe_name,
        recipe_version = excluded.recipe_version,
        space_id = COALESCE(excluded.space_id, compiled_dataset_shards.space_id),
        provenance_json = excluded.provenance_json`,
      input.shardId,
      input.recipeName,
      input.recipeVersion,
      input.datasetKind,
      input.dialect,
      input.mMin,
      input.mMax,
      input.exampleCount,
      input.storagePath,
      input.byteSize,
      input.tenantScope,
      input.spaceId ?? null,
      input.provenanceJson,
    );
  }

  updateCompiledDatasetShardProvenance(shardId: string, provenanceJson: string): void {
    this.run(`UPDATE compiled_dataset_shards SET provenance_json = ? WHERE shard_id = ?`, provenanceJson, shardId);
  }

  updateCompiledDatasetShardSpaceId(shardId: string, spaceId: string | null): void {
    this.run(`UPDATE compiled_dataset_shards SET space_id = ? WHERE shard_id = ?`, spaceId, shardId);
  }

  listCompiledDatasetShards(filter?: CompiledDatasetShardFilter): ShardDbRow[] {
    const where: string[] = filter?.includePrivate ? [] : ["tenant_scope = 'public'"];
    const params: unknown[] = [];
    if (filter?.recipeName) {
      where.push("recipe_name = ?");
      params.push(filter.recipeName);
    }
    if (filter?.dialect) {
      where.push("dialect = ?");
      params.push(filter.dialect);
    }
    if (filter?.datasetKind) {
      where.push("dataset_kind = ?");
      params.push(filter.datasetKind);
    }
    if (filter?.spaceId) {
      where.push("space_id = ?");
      params.push(filter.spaceId);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderClause =
      filter?.orderBy === "created_desc" ? "ORDER BY created_at DESC" : "ORDER BY m_min ASC, created_at DESC";
    return this.all<ShardDbRow>(`SELECT * FROM compiled_dataset_shards ${whereClause} ${orderClause}`, ...params);
  }

  getCompiledDatasetShardById(shardId: string): ShardDbRow | undefined {
    return this.get<ShardDbRow>(`SELECT * FROM compiled_dataset_shards WHERE shard_id = ?`, shardId);
  }

  upsertMemoryShardManifest(input: UpsertMemoryShardManifestInput): void {
    this.ensureSchema();
    this.run(
      `INSERT INTO memory_shard_manifests (
        shard_id, recipe_name, recipe_version, dataset_kind, dialect,
        origin_node, signer_pubkey, memory_contract_json, ai_governance_json,
        example_count, byte_size, tenant_scope, space_id, provenance_json
      ) VALUES (?, ?, ?, 'memory-shard', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shard_id) DO UPDATE SET
        origin_node = excluded.origin_node,
        signer_pubkey = excluded.signer_pubkey,
        memory_contract_json = excluded.memory_contract_json,
        ai_governance_json = excluded.ai_governance_json,
        example_count = excluded.example_count,
        byte_size = excluded.byte_size,
        space_id = COALESCE(excluded.space_id, memory_shard_manifests.space_id),
        provenance_json = excluded.provenance_json`,
      input.shardId,
      input.recipeName,
      input.recipeVersion,
      input.dialect,
      input.originNode,
      input.signerPubkey,
      input.memoryContractJson,
      input.aiGovernanceJson,
      input.exampleCount,
      input.byteSize,
      input.tenantScope,
      input.spaceId ?? null,
      input.provenanceJson,
    );
  }

  getCompiledDatasetShardProvenance(shardId: string): string | undefined {
    const row = this.get<{ provenance_json: string }>(
      `SELECT provenance_json FROM compiled_dataset_shards WHERE shard_id = ?`,
      shardId,
    );
    return row?.provenance_json;
  }

  getMemoryShardManifestProvenance(shardId: string): string | undefined {
    this.ensureSchema();
    const row = this.get<{ provenance_json: string }>(
      `SELECT provenance_json FROM memory_shard_manifests WHERE shard_id = ?`,
      shardId,
    );
    return row?.provenance_json;
  }

  listCompiledDatasetShardProvenanceMatches(manifestCid: string, targetReleaseId: string): ShardProvenanceRow[] {
    return this.all<ShardProvenanceRow>(
      `SELECT shard_id, provenance_json FROM compiled_dataset_shards
       WHERE shard_id = ? OR (recipe_name || '@' || recipe_version) = ?`,
      manifestCid,
      targetReleaseId,
    );
  }

  listMemoryShardManifestProvenanceMatches(manifestCid: string, targetReleaseId: string): ShardProvenanceRow[] {
    this.ensureSchema();
    return this.all<ShardProvenanceRow>(
      `SELECT shard_id, provenance_json FROM memory_shard_manifests
       WHERE shard_id = ? OR (recipe_name || '@' || recipe_version) = ?`,
      manifestCid,
      targetReleaseId,
    );
  }

  updateMemoryShardManifestProvenance(shardId: string, provenanceJson: string): void {
    this.ensureSchema();
    this.run(`UPDATE memory_shard_manifests SET provenance_json = ? WHERE shard_id = ?`, provenanceJson, shardId);
  }

  insertVerificationAttestation(input: InsertVerificationAttestationInput): void {
    this.ensureSchema();
    this.run(
      `INSERT INTO federated_verification_attestations (
        target_release_id, manifest_cid, verifier_node, verifier_pubkey,
        gate1, gate2, gate3, gate4, all_gates_passed, verified_at_iso, proof_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(target_release_id, verifier_node, verifier_pubkey) DO UPDATE SET
        manifest_cid = excluded.manifest_cid,
        gate1 = excluded.gate1,
        gate2 = excluded.gate2,
        gate3 = excluded.gate3,
        gate4 = excluded.gate4,
        all_gates_passed = excluded.all_gates_passed,
        verified_at_iso = excluded.verified_at_iso,
        proof_json = COALESCE(excluded.proof_json, federated_verification_attestations.proof_json)`,
      input.targetReleaseId,
      input.manifestCid,
      input.verifierNode,
      input.verifierPubkey,
      input.gate1 ? 1 : 0,
      input.gate2 ? 1 : 0,
      input.gate3 ? 1 : 0,
      input.gate4 ? 1 : 0,
      input.allGatesPassed ? 1 : 0,
      input.verifiedAtIso,
      input.proofJson,
    );
  }

  countAttestations(targetShardId: string, manifestCid: string = targetShardId): AttestationCountSummary {
    this.ensureSchema();
    const row = this.get<{
      independent_reproductions: number | null;
      total_attestations: number;
    }>(
      `SELECT
        SUM(CASE WHEN all_gates_passed = 1 THEN 1 ELSE 0 END) AS independent_reproductions,
        COUNT(*) AS total_attestations
      FROM federated_verification_attestations
      WHERE target_release_id = ? OR manifest_cid = ?`,
      targetShardId,
      manifestCid,
    );
    return {
      independentReproductions: Number(row?.independent_reproductions ?? 0),
      totalAttestations: Number(row?.total_attestations ?? 0),
    };
  }

  /**
   * Looks up a provenance node's CID and author user ID by content identifier.
   */
  getProvenanceNodeByCid(cid: string): ProvenanceNodeAuthorRow | undefined {
    return this.get<ProvenanceNodeAuthorRow>(`SELECT cid, author_user_id FROM provenance_nodes WHERE cid = ?`, cid);
  }

  /**
   * Upserts a federated memory shard manifest received over ActivityPub without overwriting local size/governance metadata.
   */
  upsertFederatedMemoryShardManifest(input: UpsertFederatedMemoryShardManifestInput): void {
    this.ensureSchema();
    this.run(
      `INSERT INTO memory_shard_manifests (
         shard_id, recipe_name, recipe_version, dataset_kind, dialect,
         origin_node, signer_pubkey, memory_contract_json, ai_governance_json,
         tenant_scope, provenance_json
       ) VALUES (?, ?, ?, 'memory-shard', 'polyglot', ?, ?, ?, ?, 'public', ?)
       ON CONFLICT(shard_id) DO UPDATE SET
         origin_node = excluded.origin_node,
         signer_pubkey = excluded.signer_pubkey,
         provenance_json = excluded.provenance_json`,
      input.shardId,
      input.recipeName,
      input.recipeVersion,
      input.originNode,
      input.signerPubkey,
      input.memoryContractJson,
      input.aiGovernanceJson,
      input.provenanceJson,
    );
  }

  /**
   * Propagates the updated independent reproductions count into matching compiled dataset shards and memory shard manifests.
   */
  propagateIndependentReproductions(
    manifestCid: string,
    targetReleaseId: string,
    independentReproductions: number,
  ): void {
    const tables = ["compiled_dataset_shards", "memory_shard_manifests"] as const;
    for (const table of tables) {
      const rows =
        table === "compiled_dataset_shards"
          ? this.listCompiledDatasetShardProvenanceMatches(manifestCid, targetReleaseId)
          : this.listMemoryShardManifestProvenanceMatches(manifestCid, targetReleaseId);
      for (const row of rows) {
        try {
          const prov = JSON.parse(row.provenance_json) as Record<string, unknown>;
          prov["independentReproductions"] = independentReproductions;
          const updatedJson = JSON.stringify(prov);
          if (table === "compiled_dataset_shards") {
            this.updateCompiledDatasetShardProvenance(row.shard_id, updatedJson);
          } else {
            this.updateMemoryShardManifestProvenance(row.shard_id, updatedJson);
          }
        } catch {
          // Ignore malformed provenance JSON
        }
      }
    }
  }
}
