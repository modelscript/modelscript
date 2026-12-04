// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Federated DiskANN fan-out query, peer registry, Ed25519 manifest signing/verification,
 * verification attestation recording, and training-recipe leaderboard routes.
 */

import type { FederatedVerificationAttestation } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { ExtendedDatasetKind } from "../../database/repositories/memory.js";
import { optionalAuth, requireAdmin } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import {
  signDatasetManifestEd25519,
  verifyDatasetManifestEd25519,
  type DatasetManifestPayload,
  type DatasetManifestProof,
  type FederatedMemoryQueryRequest,
} from "../../services/federated-diskann.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  matchesParameterScaleTier,
  safeJsonParse,
  signGenericPayloadEd25519,
  verifyGenericPayloadEd25519,
  type MemoryRouterContext,
} from "./memory-helpers.js";

const LEADERBOARD_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    rank: { type: "number", required: true },
    recipeName: { type: "string", required: true },
    recipeVersion: { type: "string", required: true },
    releaseId: { type: "string", required: true },
    domain: { type: "string", required: true },
    dialects: { type: "array", required: true, items: { type: "string" } },
    parameterScale: { type: "string", required: true },
    passAt1: { type: "number", required: true },
    gate1To4PassRate: { type: "number", required: true },
    score: { type: "number", required: true },
    efficiencyAdjustedScore: { type: "number", required: true },
    independentReproductions: { type: "number", required: true },
    shardCount: { type: "number", required: true },
    totalExamples: { type: "number", required: true },
    createdAt: { type: "string", required: true },
  },
} as const;

export function createFederationAndLeaderboardsRouter(ctx: MemoryRouterContext): Router {
  const router = createRouter();
  const { database, federated } = ctx;

  /**
   * POST /api/v1/memory/federated/query
   * Federated public-only DiskANN fan-out query across local memory and trusted peer ModelScript nodes.
   * Strictly enforces `tenantScope: "public"` and never forwards private org scope or credentials.
   */
  router.post("/federated/query", optionalAuth, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Partial<FederatedMemoryQueryRequest>;
      const mode = body.mode === "latent" ? "latent" : "hybrid";
      if (mode === "latent" && (!Array.isArray(body.latentVector) || body.latentVector.length === 0)) {
        return res.status(400).json({ error: "latentVector array is required when mode === 'latent'." });
      }
      if (mode === "hybrid" && (typeof body.textQuery !== "string" || !body.textQuery.trim())) {
        return res.status(400).json({ error: "textQuery string is required when mode === 'hybrid'." });
      }

      const response = await federated.queryFederated({
        mode,
        latentVector: body.latentVector,
        embedderId: body.embedderId,
        embedderHash: body.embedderHash,
        textQuery: body.textQuery,
        packagePins: body.packagePins,
        dialects: body.dialects,
        includeSocialPosts: body.includeSocialPosts,
        topK: body.topK,
        tenantScope: "public",
        peerUrls: Array.isArray(body.peerUrls) ? body.peerUrls.map(String) : undefined,
        peerTimeoutMs: typeof body.peerTimeoutMs === "number" ? body.peerTimeoutMs : undefined,
      });
      return res.json(response);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to execute federated DiskANN query") });
    }
  });

  /**
   * GET /api/v1/memory/federated/peers
   * Lists trusted federated DiskANN peer ModelScript nodes.
   */
  router.get("/federated/peers", optionalAuth, (_req: Request, res: Response) => {
    try {
      const peers = federated.listPeers(true);
      return res.json({
        localInstance: federated.getLocalInstanceId(),
        peers,
        total: peers.length,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list federated memory peers") });
    }
  });

  /**
   * POST /api/v1/memory/federated/peers
   * Registers or updates a trusted peer ModelScript node URL for federated DiskANN fan-out.
   */
  router.post("/federated/peers", requireAdmin, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        peerUrl?: unknown;
        label?: unknown;
        publicKeyMultibase?: unknown;
        enabled?: unknown;
      };
      if (typeof body.peerUrl !== "string" || !body.peerUrl.trim()) {
        return res.status(400).json({ error: "peerUrl string is required." });
      }

      const peer = federated.addPeer({
        peerUrl: body.peerUrl,
        label: typeof body.label === "string" ? body.label : undefined,
        publicKeyMultibase: typeof body.publicKeyMultibase === "string" ? body.publicKeyMultibase : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      });
      return res.status(201).json({ success: true, peer });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes("peerUrl") ||
        msg.includes("Invalid") ||
        msg.includes("Forbidden") ||
        msg.includes("Unsupported") ||
        msg.includes("Air-Gap")
      ) {
        return res.status(400).json({ error: msg });
      }
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to register federated memory peer") });
    }
  });

  /**
   * DELETE /api/v1/memory/federated/peers
   * Removes a peer ModelScript node from `federated_memory_peers`.
   */
  router.delete("/federated/peers", requireAdmin, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { peerUrl?: unknown };
      const rawUrl =
        (typeof body.peerUrl === "string" && body.peerUrl.trim()) ||
        (typeof req.query["peerUrl"] === "string" && req.query["peerUrl"].trim()) ||
        "";
      if (!rawUrl) {
        return res.status(400).json({ error: "peerUrl is required." });
      }
      const removed = federated.removePeer(rawUrl);
      if (!removed) {
        return res.status(404).json({ error: "Federated peer not found." });
      }
      return res.json({ success: true, removed: true, peerUrl: rawUrl });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to remove federated memory peer") });
    }
  });

  /**
   * POST /api/v1/memory/federated/sign-manifest
   * Cryptographically signs a `dataset-pretrain`, `dataset-posttrain`, `training-recipe`,
   * or `memory-shard` manifest using Ed25519 (`eddsa-jcs-2022`).
   */
  router.post("/federated/sign-manifest", requireAdmin, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        manifest?: (Omit<DatasetManifestPayload, "datasetKind"> & { datasetKind: ExtendedDatasetKind }) | undefined;
        privateKeyPem?: string | undefined;
        verificationMethod?: string | undefined;
        created?: string | undefined;
      };
      if (!body.manifest || typeof body.manifest !== "object") {
        return res.status(400).json({ error: "manifest object is required." });
      }

      if (body.manifest.datasetKind === "memory-shard") {
        if (typeof body.manifest["recipeName"] !== "string" || !body.manifest["recipeName"].trim()) {
          return res.status(400).json({ error: "Manifest recipeName is required." });
        }
        if (typeof body.manifest["recipeVersion"] !== "string" || !body.manifest["recipeVersion"].trim()) {
          return res.status(400).json({ error: "Manifest recipeVersion is required." });
        }
        const signed = signGenericPayloadEd25519(body.manifest as Record<string, unknown>, {
          privateKeyPem: typeof body.privateKeyPem === "string" ? body.privateKeyPem : undefined,
          verificationMethod: typeof body.verificationMethod === "string" ? body.verificationMethod : undefined,
          created: typeof body.created === "string" ? body.created : undefined,
        });
        return res.status(200).json({ manifest: signed.payload, proof: signed.proof });
      }

      const signed = signDatasetManifestEd25519(body.manifest as DatasetManifestPayload, {
        privateKeyPem: typeof body.privateKeyPem === "string" ? body.privateKeyPem : undefined,
        verificationMethod: typeof body.verificationMethod === "string" ? body.verificationMethod : undefined,
        created: typeof body.created === "string" ? body.created : undefined,
      });
      return res.status(200).json(signed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Invalid datasetKind") || msg.includes("required") || msg.includes("Unsupported signing key")) {
        return res.status(400).json({ error: msg });
      }
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to sign dataset manifest") });
    }
  });

  /**
   * POST /api/v1/memory/federated/verify-manifest
   * Verifies an Ed25519 (`eddsa-jcs-2022`) signed dataset or `memory-shard` manifest.
   */
  router.post("/federated/verify-manifest", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        manifest?: (Omit<DatasetManifestPayload, "datasetKind"> & { datasetKind: ExtendedDatasetKind }) | undefined;
        proof?: Partial<DatasetManifestProof> | undefined;
        expectedPublicKeyPem?: string | undefined;
        expectedPublicKeyMultibase?: string | undefined;
        trustedPublicKeys?: string[] | undefined;
      };
      if (!body.manifest || typeof body.manifest !== "object" || !body.proof || typeof body.proof !== "object") {
        return res.status(400).json({ error: "manifest and proof objects are required." });
      }

      const verifyOpts = {
        expectedPublicKeyPem: typeof body.expectedPublicKeyPem === "string" ? body.expectedPublicKeyPem : undefined,
        expectedPublicKeyMultibase:
          typeof body.expectedPublicKeyMultibase === "string" ? body.expectedPublicKeyMultibase : undefined,
        trustedPublicKeys: Array.isArray(body.trustedPublicKeys)
          ? body.trustedPublicKeys.filter((k): k is string => typeof k === "string")
          : undefined,
      };

      if (body.manifest.datasetKind === "memory-shard") {
        const verification = verifyGenericPayloadEd25519(
          body.manifest as Record<string, unknown>,
          body.proof,
          verifyOpts,
        );
        return res.status(200).json({
          ...verification,
          datasetKind: "memory-shard",
        });
      }

      const verification = verifyDatasetManifestEd25519(
        { manifest: body.manifest as DatasetManifestPayload, proof: body.proof },
        verifyOpts,
      );
      return res.status(200).json(verification);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to verify dataset manifest") });
    }
  });

  /**
   * POST /api/v1/memory/federated/attest
   * Records a signed `FederatedVerificationAttestation` from an independent peer node and
   * increments `independentReproductions` for the target release / manifest.
   */
  router.post("/federated/attest", requireAdmin, (req: Request, res: Response) => {
    try {
      const rawBody = (req.body ?? {}) as {
        attestation?: Partial<FederatedVerificationAttestation> | undefined;
        proof?: Partial<DatasetManifestProof> | undefined;
      } & Partial<FederatedVerificationAttestation>;

      const rawAttest = rawBody.attestation && typeof rawBody.attestation === "object" ? rawBody.attestation : rawBody;
      const attestType = rawAttest.type ?? "msnet:VerificationAttestation";
      if (attestType !== "msnet:VerificationAttestation") {
        return res.status(400).json({ error: "attestation.type must be 'msnet:VerificationAttestation'." });
      }

      const targetReleaseId = typeof rawAttest.targetReleaseId === "string" ? rawAttest.targetReleaseId.trim() : "";
      const manifestCid = typeof rawAttest.manifestCid === "string" ? rawAttest.manifestCid.trim() : "";
      const verifierNode = typeof rawAttest.verifierNode === "string" ? rawAttest.verifierNode.trim() : "";
      const verifierPubkey = typeof rawAttest.verifierPubkey === "string" ? rawAttest.verifierPubkey.trim() : "";
      const passedGates = rawAttest.passedGates;

      if (!targetReleaseId || !manifestCid || !verifierNode || !verifierPubkey) {
        return res.status(400).json({
          error: "targetReleaseId, manifestCid, verifierNode, and verifierPubkey are required.",
        });
      }
      if (
        !passedGates ||
        typeof passedGates.gate1 !== "boolean" ||
        typeof passedGates.gate2 !== "boolean" ||
        typeof passedGates.gate3 !== "boolean" ||
        typeof passedGates.gate4 !== "boolean"
      ) {
        return res.status(400).json({
          error: "passedGates with boolean gate1, gate2, gate3, and gate4 is required.",
        });
      }

      const attestation: FederatedVerificationAttestation = {
        type: "msnet:VerificationAttestation",
        targetReleaseId,
        manifestCid,
        verifierNode,
        verifierPubkey,
        passedGates: {
          gate1: passedGates.gate1,
          gate2: passedGates.gate2,
          gate3: passedGates.gate3,
          gate4: passedGates.gate4,
        },
        verifiedAtIso:
          typeof rawAttest.verifiedAtIso === "string" && rawAttest.verifiedAtIso.trim()
            ? rawAttest.verifiedAtIso.trim()
            : new Date().toISOString(),
      };

      // If an Ed25519 proof accompanies the attestation, cryptographically verify it
      if (rawBody.proof && typeof rawBody.proof === "object") {
        const proofCheck = verifyGenericPayloadEd25519(
          attestation as unknown as Record<string, unknown>,
          rawBody.proof,
          { expectedPublicKeyMultibase: verifierPubkey },
        );
        if (!proofCheck.valid) {
          return res.status(400).json({
            error: proofCheck.error ?? "Invalid Ed25519 attestation proof.",
          });
        }
      }

      const allGatesPassed =
        attestation.passedGates.gate1 &&
        attestation.passedGates.gate2 &&
        attestation.passedGates.gate3 &&
        attestation.passedGates.gate4;

      database.memory.insertVerificationAttestation({
        targetReleaseId: attestation.targetReleaseId,
        manifestCid: attestation.manifestCid,
        verifierNode: attestation.verifierNode,
        verifierPubkey: attestation.verifierPubkey,
        gate1: attestation.passedGates.gate1,
        gate2: attestation.passedGates.gate2,
        gate3: attestation.passedGates.gate3,
        gate4: attestation.passedGates.gate4,
        allGatesPassed,
        verifiedAtIso: attestation.verifiedAtIso,
        proofJson: rawBody.proof ? JSON.stringify(rawBody.proof) : null,
      });

      const { independentReproductions, totalAttestations } = database.memory.countAttestations(
        attestation.targetReleaseId,
        attestation.manifestCid,
      );

      // Propagate updated independentReproductions into matching compiled_dataset_shards & memory_shard_manifests
      const matchingDatasetRows = database.memory.listCompiledDatasetShardProvenanceMatches(
        attestation.manifestCid,
        attestation.targetReleaseId,
      );
      for (const row of matchingDatasetRows) {
        const prov = safeJsonParse<Record<string, unknown>>(row.provenance_json, {});
        prov["independentReproductions"] = independentReproductions;
        database.memory.updateCompiledDatasetShardProvenance(row.shard_id, JSON.stringify(prov));
      }

      const matchingMemoryRows = database.memory.listMemoryShardManifestProvenanceMatches(
        attestation.manifestCid,
        attestation.targetReleaseId,
      );
      for (const row of matchingMemoryRows) {
        const prov = safeJsonParse<Record<string, unknown>>(row.provenance_json, {});
        prov["independentReproductions"] = independentReproductions;
        database.memory.updateMemoryShardManifestProvenance(row.shard_id, JSON.stringify(prov));
      }

      return res.status(201).json({
        success: true,
        attestation,
        allGatesPassed,
        independentReproductions,
        totalAttestations,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to record federated attestation") });
    }
  });

  /**
   * GET /api/v1/memory/leaderboards
   * Returns verified `training-recipe` entries ranked by `Pass@1 * Gate1To4PassRate`,
   * filterable by `domain` and `parameterScale` tier (e.g., `<1.5B`, `<=1.5B`, `<3B`, `<10B`).
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/memory",
      path: "/leaderboards",
      summary: "Get verified training-recipe domain leaderboards",
      tags: ["memory"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          domain: { type: "string" },
          parameterScale: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Ranked training-recipe leaderboard",
          schema: {
            type: "object",
            properties: {
              entries: { type: "array", required: true, items: LEADERBOARD_ENTRY_SCHEMA },
              total: { type: "number", required: true },
              rankingFormula: { type: "string", required: true },
              filters: {
                type: "object",
                required: true,
                properties: {
                  domain: { type: "string", required: true, nullable: true },
                  parameterScale: { type: "string", required: true, nullable: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const domainFilter =
          typeof query.domain === "string" && query.domain.trim() ? query.domain.trim().toLowerCase() : undefined;
        const scaleFilter =
          typeof query.parameterScale === "string" && query.parameterScale.trim()
            ? query.parameterScale.trim()
            : undefined;

        const rows = database.memory.listCompiledDatasetShards({
          includePrivate: false,
          datasetKind: "training-recipe",
          orderBy: "created_desc",
        });

        // Aggregate shards by (recipe_name, recipe_version)
        const grouped = new Map<
          string,
          {
            recipeName: string;
            recipeVersion: string;
            releaseId: string;
            domain: string;
            dialects: Set<string>;
            parameterScale: string;
            passAt1: number;
            gate1To4PassRate: number;
            independentReproductions: number;
            shardIds: string[];
            totalExamples: number;
            createdAt: string;
          }
        >();

        for (const row of rows) {
          const key = `${row.recipe_name}@${row.recipe_version}`;
          const prov = safeJsonParse<Record<string, unknown>>(row.provenance_json, {});
          const metrics = (prov["benchmarkMetrics"] as Record<string, unknown> | undefined) ?? {};
          const targetModel = (prov["targetModel"] as Record<string, unknown> | undefined) ?? {};

          const releaseId = typeof prov["releaseId"] === "string" ? prov["releaseId"] : key;
          const domain =
            typeof prov["domain"] === "string" && prov["domain"].trim()
              ? prov["domain"].trim().toLowerCase()
              : row.dialect.toLowerCase();
          const parameterScale =
            typeof prov["parameterScale"] === "string"
              ? prov["parameterScale"]
              : typeof targetModel["parameterScale"] === "string"
                ? targetModel["parameterScale"]
                : typeof prov["targetModelScale"] === "string"
                  ? prov["targetModelScale"]
                  : "1.5B";

          const passAt1 =
            typeof metrics["passAt1"] === "number"
              ? metrics["passAt1"]
              : typeof prov["passAt1"] === "number"
                ? prov["passAt1"]
                : 0;
          const gate1To4PassRate =
            typeof metrics["gate1To4PassRate"] === "number"
              ? metrics["gate1To4PassRate"]
              : typeof prov["gate1To4PassRate"] === "number"
                ? prov["gate1To4PassRate"]
                : 1;

          const dbAttestCount = database.memory.countAttestations(releaseId, row.shard_id).independentReproductions;
          const provAttestCount =
            typeof prov["independentReproductions"] === "number" ? prov["independentReproductions"] : 0;
          const independentReproductions = Math.max(dbAttestCount, provAttestCount);

          const existing = grouped.get(key);
          if (!existing) {
            const dialects = new Set<string>([row.dialect.toLowerCase()]);
            if (Array.isArray(prov["dialects"])) {
              for (const d of prov["dialects"]) {
                if (typeof d === "string") dialects.add(d.toLowerCase());
              }
            }
            grouped.set(key, {
              recipeName: row.recipe_name,
              recipeVersion: row.recipe_version,
              releaseId,
              domain,
              dialects,
              parameterScale,
              passAt1,
              gate1To4PassRate,
              independentReproductions,
              shardIds: [row.shard_id],
              totalExamples: row.example_count,
              createdAt: row.created_at,
            });
          } else {
            existing.shardIds.push(row.shard_id);
            existing.totalExamples += row.example_count;
            existing.dialects.add(row.dialect.toLowerCase());
            existing.independentReproductions = Math.max(existing.independentReproductions, independentReproductions);
          }
        }

        const entries = Array.from(grouped.values())
          .filter((entry) => {
            if (domainFilter && domainFilter !== "all") {
              if (entry.domain !== domainFilter && !entry.dialects.has(domainFilter)) {
                return false;
              }
            }
            if (scaleFilter && !matchesParameterScaleTier(entry.parameterScale, scaleFilter)) {
              return false;
            }
            return true;
          })
          .map((entry) => {
            const efficiencyAdjustedScore = Number((entry.passAt1 * entry.gate1To4PassRate).toFixed(6));
            return {
              recipeName: entry.recipeName,
              recipeVersion: entry.recipeVersion,
              releaseId: entry.releaseId,
              domain: entry.domain,
              dialects: Array.from(entry.dialects),
              parameterScale: entry.parameterScale,
              passAt1: entry.passAt1,
              gate1To4PassRate: entry.gate1To4PassRate,
              score: efficiencyAdjustedScore,
              efficiencyAdjustedScore,
              independentReproductions: entry.independentReproductions,
              shardCount: entry.shardIds.length,
              totalExamples: entry.totalExamples,
              createdAt: entry.createdAt,
            };
          })
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (b.independentReproductions !== a.independentReproductions) {
              return b.independentReproductions - a.independentReproductions;
            }
            return a.recipeName.localeCompare(b.recipeName);
          })
          .map((entry, idx) => ({
            rank: idx + 1,
            ...entry,
          }));

        send(200, {
          entries,
          total: entries.length,
          rankingFormula: "Pass@1 * Gate1To4PassRate",
          filters: {
            domain: domainFilter ?? null,
            parameterScale: scaleFilter ?? null,
          },
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to compute domain leaderboards") });
      }
    },
  );

  return router;
}
