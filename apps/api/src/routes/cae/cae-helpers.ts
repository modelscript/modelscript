// SPDX-License-Identifier: AGPL-3.0-or-later

import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { CaeSolverType } from "../../services/cae-telemetry-streamer.js";
import { HpcEngine } from "../../services/hpc/hpc-engine.js";

export const CAE_CACHE_DIR = path.join(process.cwd(), "data", "physics-cache");
export const CAE_UPLOAD_DIR = path.join(CAE_CACHE_DIR, "uploads");

export function ensureCaeDir(): void {
  if (!fs.existsSync(CAE_CACHE_DIR)) {
    fs.mkdirSync(CAE_CACHE_DIR, { recursive: true });
  }
  if (!fs.existsSync(CAE_UPLOAD_DIR)) {
    fs.mkdirSync(CAE_UPLOAD_DIR, { recursive: true });
  }
}

export function sha256(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function sanitizeHash(hash: string): string {
  const safe = path.basename(hash).replace(/[^a-f0-9]/gi, "");
  if (!safe || safe.length < 8) {
    throw new Error("Invalid hash identifier");
  }
  return safe;
}

export const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureCaeDir();
      cb(null, CAE_UPLOAD_DIR);
    },
    filename: (_req, _file, cb) => cb(null, `msx-cae-upload-${crypto.randomBytes(16).toString("hex")}.tmp`),
  }),
  limits: { fileSize: 250 * 1024 * 1024 }, // 250 MB
});

export function getSafeCaeUploadPath(filePath: string | undefined): string | null {
  if (!filePath || typeof filePath !== "string") return null;
  const resolvedDir = path.resolve(CAE_UPLOAD_DIR);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return resolvedPath;
}

let sharedCaeHpcEngine: HpcEngine | null = null;
export function getSharedCaeHpcEngine(): HpcEngine {
  if (!sharedCaeHpcEngine) {
    sharedCaeHpcEngine = new HpcEngine();
  }
  return sharedCaeHpcEngine;
}

export function resolveCaeSolverType(solver: unknown): CaeSolverType {
  return solver === "su2" ? "su2" : solver === "openfoam" ? "openfoam" : "calculix";
}
