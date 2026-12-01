// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hub RLVR REST API & Certified Leaderboard routes (`/api/v1/rlvr`).
 *
 * Coordinates the RLVR domain sub-routers:
 * 1. Environment discovery, leaderboard queries, redacted task exports, and benchmark catalog
 * 2. Trace submission, sealed server-side evaluation, Ed25519 certificate verification, and async eval jobs
 */

import express from "express";
import type {
  RlvrEvalJob,
  RlvrEvalJobResult,
  RlvrEvalJobStatus,
  RlvrLeaderboardEntry,
} from "../services/rlvr-store.js";
import { createEnvsAndLeaderboardRouter } from "./rlvr/envs-and-leaderboard.js";
import {
  canonicalizeCertificatePayload,
  verifyRlvrCertificateSignature,
  type RlvrCertificatePayloadData,
  type RlvrSignedCertificate,
  type RlvrSigningKeyPair,
  type RlvrStoredCertificate,
  type RlvrVerificationCertificate,
} from "./rlvr/rlvr-certificates.js";
import { createRlvrRouterContext, type RlvrEnvironmentCard, type RlvrRouterOptions } from "./rlvr/rlvr-verifiers.js";
import { createSubmissionsAndJobsRouter } from "./rlvr/submissions-and-jobs.js";

export { canonicalizeCertificatePayload, verifyRlvrCertificateSignature };
export type {
  RlvrCertificatePayloadData,
  RlvrEnvironmentCard,
  RlvrEvalJob,
  RlvrEvalJobResult,
  RlvrEvalJobStatus,
  RlvrLeaderboardEntry,
  RlvrRouterOptions,
  RlvrSignedCertificate,
  RlvrSigningKeyPair,
  RlvrStoredCertificate,
  RlvrVerificationCertificate,
};

/**
 * Creates the Express router for Hub RLVR environments, certified trace submission,
 * leaderboard queries, signed verification certificates, async eval jobs, task export,
 * and sealed server-side evaluation.
 */
export function rlvrRouter(options: RlvrRouterOptions = {}): express.Router {
  const router = express.Router();
  const ctx = createRlvrRouterContext(options);

  router.use(createEnvsAndLeaderboardRouter(ctx));
  router.use(createSubmissionsAndJobsRouter(ctx));

  return router;
}
