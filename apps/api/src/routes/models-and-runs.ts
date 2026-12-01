// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Model Registry, Live Training Runs Telemetry, Formal-Proof-Gated Promotion,
 * and Chunked Multipart Weight Storage API.
 *
 * Mounted at:
 *   - `/api/v1/runs`   (`runsRouter(database)`)
 *   - `/api/v1/models` (`modelsRouter(database, storageDir)`)
 */

export {
  signPromotionAttestationEd25519,
  verifyPromotionAttestationEd25519,
  type ModelPromotionStage,
  type ModelRegistryKind,
  type StoredPromotionProof,
  type TrainingRunBackend,
  type TrainingRunStatus,
} from "./models-and-runs/attestation-helpers.js";
export { modelsRouter } from "./models-and-runs/models.js";
export { runsRouter } from "./models-and-runs/runs.js";
