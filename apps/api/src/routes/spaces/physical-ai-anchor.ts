// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseSpaceAnchorManifest,
  runMujocoRollout,
  validateSpaceAnchorManifest,
  type MujocoDomainRandomization,
  type MujocoRolloutResult,
  type SpaceAnchorManifest,
} from "@modelscript/simulate";
import { Router as createRouter, type Request, type Response, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { LocalGitVaultService, normalizeGitFilePath, sanitizeGitRef } from "../../services/local-git-vault.js";
import { commitFilesToBareGitVault, ensureSpaceGitVaultInitialized } from "../../services/spaces/space-git-vault.js";
import { SysML2OmgService, type OmgElement } from "../../services/sysml2-omg-service.js";
import { buildSignedCertificate, createRlvrSigner, sha256Hex } from "../rlvr/rlvr-certificates.js";
import { findSpaceOr404, isCallerAdmin, resolveSpaceBareRepoPath } from "./space-helpers.js";

const SPACE_ANCHOR_PATH = "space.anchor.json";

export interface SpaceRequirementVerdict {
  requirementId: string;
  gateKind: string;
  threshold: number;
  actualValue: number;
  passed: boolean;
}

function evaluateAnchorRequirements(
  anchor: SpaceAnchorManifest | undefined,
  rollouts: Array<{ cornerId: string; rollout: MujocoRolloutResult }>,
): SpaceRequirementVerdict[] {
  const bindings = anchor?.requirementBindings ?? [];
  if (bindings.length === 0 || rollouts.length === 0) return [];

  return bindings.map((b) => {
    let worstActual = Number.NaN;
    let passed = true;

    for (const { rollout } of rollouts) {
      const zIdx = rollout.states.indexOf("base.z");
      const minZ =
        zIdx >= 0 && rollout.y.length > 0
          ? Math.min(...rollout.y.map((row) => row[zIdx] ?? rollout.finalBasePos[2]))
          : rollout.finalBasePos[2];

      let val = 0;
      let ok = true;
      switch (b.gateKind) {
        case "min_base_height":
          val = minZ;
          ok = val >= b.threshold;
          worstActual = Number.isNaN(worstActual) ? val : Math.min(worstActual, val);
          break;
        case "min_keepout_clearance":
          val = rollout.minKeepOutDistanceM;
          ok = val >= b.threshold;
          worstActual = Number.isNaN(worstActual) ? val : Math.min(worstActual, val);
          break;
        case "max_contact_force":
          val = rollout.peakContactForceN;
          ok = val <= b.threshold;
          worstActual = Number.isNaN(worstActual) ? val : Math.max(worstActual, val);
          break;
        case "max_peak_torque":
          val = rollout.peakTorqueNm;
          ok = val <= b.threshold;
          worstActual = Number.isNaN(worstActual) ? val : Math.max(worstActual, val);
          break;
        case "goal_reach": {
          const gp = anchor?.anchors.goalZone?.pos ?? [0, 0, 0];
          val = Math.hypot(
            rollout.finalBasePos[0] - gp[0],
            rollout.finalBasePos[1] - gp[1],
            rollout.finalBasePos[2] - gp[2],
          );
          const limit = b.threshold > 0 ? b.threshold : (anchor?.anchors.goalZone?.radius ?? 0.5);
          ok = val <= limit;
          worstActual = Number.isNaN(worstActual) ? val : Math.max(worstActual, val);
          break;
        }
      }
      if (!ok) passed = false;
    }

    return {
      requirementId: b.requirementId,
      gateKind: b.gateKind,
      threshold: b.threshold,
      actualValue: Number(Math.min(9999, Number.isNaN(worstActual) ? 0 : worstActual).toFixed(4)),
      passed,
    };
  });
}

function extractPdFromMjcf(xml: string): { kp: number; kd: number } {
  const kpMatch = /\bkp\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(xml);
  const kdMatch = /\b(?:kv|kd)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(xml);
  const kp = kpMatch ? Number.parseFloat(kpMatch[1] ?? kpMatch[2] ?? "") : Number.NaN;
  const kd = kdMatch ? Number.parseFloat(kdMatch[1] ?? kdMatch[2] ?? "") : Number.NaN;
  return {
    kp: Number.isFinite(kp) ? kp : 24,
    kd: Number.isFinite(kd) ? kd : 2.5,
  };
}

export function createPhysicalAiAnchorRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const localGitVault = new LocalGitVaultService();

  router.get("/:namespace/:slug/physical-ai/anchor", optionalAuth, (req: Request, res: Response): void => {
    const space = findSpaceOr404(database, req, res);
    if (!space) return;

    const repoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
    if (!repoPath) {
      res.status(404).json({ error: "Space Git vault not initialized." });
      return;
    }

    const defaultBranch = space.default_branch || "main";
    const ref = sanitizeGitRef(req.query["ref"], defaultBranch);
    const fileRes = localGitVault.readGitFileContent(repoPath, SPACE_ANCHOR_PATH, ref, defaultBranch);
    if (!fileRes) {
      res.status(404).json({ error: "Space anchor manifest (space.anchor.json) not found." });
      return;
    }

    try {
      const jsonText = Buffer.from(fileRes.content, "base64").toString("utf-8");
      const anchor = parseSpaceAnchorManifest(jsonText);
      const commits = localGitVault.readGitCommits(repoPath, ref, 1);
      res.status(200).json({
        anchor,
        ref,
        commitSha: commits[0]?.sha ?? null,
      });
    } catch (err: unknown) {
      res.status(422).json({ error: err instanceof Error ? err.message : "Invalid space.anchor.json" });
    }
  });

  router.put("/:namespace/:slug/physical-ai/anchor", requireAuth, (req: Request, res: Response): void => {
    const space = findSpaceOr404(database, req, res);
    if (!space) return;
    if (!database.canUserWriteSpace(space, req.user?.id, isCallerAdmin(req))) {
      res.status(403).json({ error: "You do not have permission to modify this Space's anchor." });
      return;
    }

    const bodyObj =
      typeof req.body === "object" && req.body !== null && "anchor" in req.body
        ? (req.body as { anchor: unknown }).anchor
        : req.body;
    const validation = validateSpaceAnchorManifest(bodyObj);
    if (!validation.ok) {
      res.status(400).json({ error: "Invalid space anchor manifest.", errors: validation.errors });
      return;
    }

    const defaultBranch = space.default_branch || "main";
    let repoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
    if (!repoPath) {
      const initialized = ensureSpaceGitVaultInitialized({
        dbDir: database.dbDir,
        namespace: space.owner_namespace,
        slug: space.slug,
        name: space.name,
        domainPreset: space.domain_preset,
        defaultBranch,
      });
      repoPath = initialized.repoPath;
    }
    if (!repoPath) {
      res.status(500).json({ error: "Unable to resolve space Git repository path." });
      return;
    }

    const commitSha = commitFilesToBareGitVault({
      repoPath,
      branch: defaultBranch,
      message: `chore(physical-ai): update ${SPACE_ANCHOR_PATH}`,
      authorName: req.user?.username || "ModelScript Space Engineer",
      authorEmail: req.user?.email || "engineer@modelscript.org",
      files: {
        [SPACE_ANCHOR_PATH]: `${JSON.stringify(validation.manifest, null, 2)}\n`,
      },
    });

    res.status(200).json({
      ok: true,
      anchor: validation.manifest,
      branch: defaultBranch,
      commitSha,
    });
  });

  router.post(
    "/:namespace/:slug/physical-ai/verify",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to run Physical AI verification in this Space." });
        return;
      }

      const body = (typeof req.body === "object" && req.body !== null ? req.body : {}) as Record<string, unknown>;
      const defaultBranch = space.default_branch || "main";
      const ref = sanitizeGitRef(body["ref"], defaultBranch);
      const repoPath = resolveSpaceBareRepoPath(database, localGitVault, space);

      // Resolve SpaceAnchorManifest (request override or vault space.anchor.json)
      let anchor: SpaceAnchorManifest | undefined;
      if (body["anchor"] !== undefined) {
        const check = validateSpaceAnchorManifest(body["anchor"]);
        if (!check.ok) {
          res.status(400).json({ error: "Invalid anchor override.", errors: check.errors });
          return;
        }
        anchor = check.manifest;
      } else if (repoPath) {
        const anchorFile = localGitVault.readGitFileContent(repoPath, SPACE_ANCHOR_PATH, ref, defaultBranch);
        if (anchorFile) {
          anchor = parseSpaceAnchorManifest(Buffer.from(anchorFile.content, "base64").toString("utf-8"));
        }
      }

      // Resolve MJCF XML (inline mjcfXml or vault mjcfPath)
      let mjcfXml = typeof body["mjcfXml"] === "string" ? body["mjcfXml"] : "";
      if (!mjcfXml && typeof body["mjcfPath"] === "string" && repoPath) {
        const normalized = normalizeGitFilePath(body["mjcfPath"]);
        if (!normalized) {
          res.status(400).json({ error: "Invalid mjcfPath." });
          return;
        }
        const f = localGitVault.readGitFileContent(repoPath, normalized, ref, defaultBranch);
        if (!f) {
          res.status(404).json({ error: `MJCF file '${normalized}' not found in Space vault.` });
          return;
        }
        mjcfXml = Buffer.from(f.content, "base64").toString("utf-8");
      }

      if (!mjcfXml.trim()) {
        res.status(400).json({ error: "Provide 'mjcfXml' or a valid 'mjcfPath' in the Space Git vault." });
        return;
      }

      const durationSec =
        typeof body["durationSec"] === "number" && body["durationSec"] > 0 ? Math.min(10, body["durationSec"]) : 0.8;
      const dt = typeof body["dt"] === "number" && body["dt"] > 0 ? body["dt"] : 0.005;
      const pd = extractPdFromMjcf(mjcfXml);
      const kp = typeof body["kp"] === "number" ? body["kp"] : pd.kp;
      const kd = typeof body["kd"] === "number" ? body["kd"] : pd.kd;
      const cornersInput = Array.isArray(body["corners"])
        ? (body["corners"] as Array<{ id?: unknown; paramOverrides?: Record<string, number> }>)
        : [];

      const cornerSpecs: Array<{ id: string; paramOverrides?: Record<string, number> }> = [
        { id: "nominal" },
        ...cornersInput.map((c, idx) => ({
          id: typeof c?.id === "string" && c.id.trim() ? c.id.trim() : `corner_${idx + 1}`,
          ...(c?.paramOverrides ? { paramOverrides: c.paramOverrides } : {}),
        })),
      ];

      const rollouts: Array<{ cornerId: string; rollout: MujocoRolloutResult }> = [];
      for (const corner of cornerSpecs) {
        const ov = corner.paramOverrides ?? {};
        const randomization: MujocoDomainRandomization = {
          ...(typeof ov["massScale"] === "number" ? { massScale: ov["massScale"] } : {}),
          ...(typeof ov["frictionScale"] === "number" ? { frictionScale: ov["frictionScale"] } : {}),
          ...(typeof ov["dampingScale"] === "number" ? { dampingScale: ov["dampingScale"] } : {}),
          ...(typeof ov["gravityZ"] === "number" ? { gravityZ: ov["gravityZ"] } : {}),
          ...(typeof ov["pushForceX"] === "number" || typeof ov["pushForceY"] === "number"
            ? {
                pushBody: "trunk",
                pushForce: [
                  typeof ov["pushForceX"] === "number" ? ov["pushForceX"] : 0,
                  typeof ov["pushForceY"] === "number" ? ov["pushForceY"] : 0,
                  0,
                ],
              }
            : {}),
        };
        const rollout = await runMujocoRollout({
          mjcfXml,
          spaceAnchor: anchor,
          durationSec,
          dt,
          randomization,
          controller: { kp, kd, torqueLimitNm: 40 },
        });
        rollouts.push({ cornerId: corner.id, rollout });
      }

      const requirementVerdicts = evaluateAnchorRequirements(anchor, rollouts);
      const reqPassCount = requirementVerdicts.filter((v) => v.passed).length;
      const allReqsPass = requirementVerdicts.length === 0 || reqPassCount === requirementVerdicts.length;
      const reward =
        requirementVerdicts.length > 0 ? Number((reqPassCount / requirementVerdicts.length).toFixed(6)) : 1.0;

      const cornerResults = rollouts.map(({ cornerId, rollout }) => {
        const perCornerReqs = evaluateAnchorRequirements(anchor, [{ cornerId, rollout }]);
        const cornerPassed = perCornerReqs.every((v) => v.passed);
        return {
          cornerId,
          passed: cornerPassed,
          backendUsed: rollout.backendUsed,
          steps: rollout.t.length,
          finalBasePos: rollout.finalBasePos,
          minKeepOutDistanceM: Number(Math.min(999, rollout.minKeepOutDistanceM).toFixed(4)),
          peakContactForceN: Number(rollout.peakContactForceN.toFixed(4)),
          peakTorqueNm: Number(rollout.peakTorqueNm.toFixed(4)),
        };
      });

      const signer = createRlvrSigner(undefined);
      const envId = `space/${space.owner_namespace}/${space.slug}/physical-ai`;
      const storedCert = buildSignedCertificate(signer, {
        envId,
        modelId: typeof body["modelId"] === "string" ? body["modelId"] : "mujoco-wasm-policy",
        seed: typeof body["seed"] === "number" ? body["seed"] : 42,
        manifestSha256: sha256Hex(JSON.stringify(anchor ?? {})),
        submissionFiles: {
          "robot.mjcf": mjcfXml,
          ...(anchor ? { [SPACE_ANCHOR_PATH]: JSON.stringify(anchor) } : {}),
        },
        hardPass: allReqsPass,
        reward,
        gateResults: requirementVerdicts.map((v) => ({
          gateId: v.requirementId,
          gate: 3,
          kind: "simulation-stl",
          passed: v.passed,
          score: v.passed ? 1 : 0,
          weight: 1,
          details: { actualValue: v.actualValue, threshold: v.threshold },
          diagnostics: v.passed
            ? []
            : [
                {
                  code: "MUJOCO_REQ_FAILED",
                  severity: "error" as const,
                  message: `${v.requirementId} failed: actual=${v.actualValue}, threshold=${v.threshold}`,
                },
              ],
          elapsedMs: 0,
        })),
      });

      let sysml2ProjectId: string | null = null;
      let sysml2CommitId: string | null = null;
      if (requirementVerdicts.length > 0) {
        try {
          const omgService = new SysML2OmgService(database);
          sysml2ProjectId = `urn:modelscript:space:${space.owner_namespace.replace(/^@/, "")}:${space.slug}`;
          if (!omgService.getProject(sysml2ProjectId)) {
            omgService.createProject(
              space.name || `${space.owner_namespace}/${space.slug}`,
              space.description || "ModelScript Physical AI Space",
              sysml2ProjectId,
            );
          }
          const newElems: OmgElement[] = requirementVerdicts.map((v) => ({
            "@id": `verdict:${v.requirementId}:${storedCert.certificate.certificateId}`,
            "@type": "VerificationCaseUsage",
            name: `${v.requirementId}_verification`,
            qualifiedName: `PhysicalAI::${v.requirementId}`,
            documentation: [`MuJoCo-WASM ${v.gateKind} actual=${v.actualValue} threshold=${v.threshold}`],
            attributes: {
              requirementId: v.requirementId,
              gateKind: v.gateKind,
              threshold: v.threshold,
              actualValue: v.actualValue,
              verdict: v.passed ? "passed" : "failed",
              certificateId: storedCert.certificate.certificateId,
            },
          }));
          const commit = omgService.createCommit(
            sysml2ProjectId,
            `chore(physical-ai): sync ${requirementVerdicts.length} MuJoCo-WASM requirement verdicts`,
            newElems,
            [],
          );
          sysml2CommitId = commit["@id"];
        } catch {
          sysml2ProjectId = null;
          sysml2CommitId = null;
        }
      }

      res.status(200).json({
        passed: allReqsPass,
        reward,
        spaceId: space.id,
        anchorSpaceId: anchor?.spaceId ?? null,
        cornerResults,
        requirementVerdicts,
        certificate: storedCert.certificate,
        sysml2ProjectId,
        sysml2CommitId,
      });
    },
  );

  return router;
}
