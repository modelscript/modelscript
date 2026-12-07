// SPDX-License-Identifier: AGPL-3.0-or-later

import { spaceAnchorToRotundaSplatConfig } from "@modelscript/rotunda";
import { Button, Label } from "@primer/react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  getSpacePhysicalAiAnchor,
  putSpacePhysicalAiAnchor,
  verifySpacePhysicalAi,
  type SpaceAnchorManifestDto,
  type SpacePhysicalAiVerifyResponse,
} from "../../api/spaces";

export interface SpacePhysicalAiAnchorCardProps {
  namespace: string;
  slug: string;
  canWrite: boolean;
}

const DEFAULT_STARTER_QUADRUPED_MJCF = `<mujoco model="MiniQuadruped">
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="trunk" pos="0 0 0.34">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.2" diaginertia="0.04 0.06 0.08"/>
      <geom name="trunk_geom" type="box" size="0.16 0.10 0.05"/>
      <body name="fl_leg" pos="0.12 0.08 -0.05">
        <joint name="fl_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <geom name="fl_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="fr_leg" pos="0.12 -0.08 -0.05">
        <joint name="fr_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <geom name="fr_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="rl_leg" pos="-0.12 0.08 -0.05">
        <joint name="rl_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <geom name="rl_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="rr_leg" pos="-0.12 -0.08 -0.05">
        <joint name="rr_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <geom name="rr_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_fl" joint="fl_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_fr" joint="fr_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_rl" joint="rl_hip" kp="30" kv="3.0" gear="1"/>
    <position name="act_rr" joint="rr_hip" kp="30" kv="3.0" gear="1"/>
  </actuator>
</mujoco>`;

export const SpacePhysicalAiAnchorCard: React.FC<SpacePhysicalAiAnchorCardProps> = ({ namespace, slug, canWrite }) => {
  const [anchor, setAnchor] = useState<SpaceAnchorManifestDto | null>(null);
  const [commitSha, setCommitSha] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<SpacePhysicalAiVerifyResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setError(null);
    getSpacePhysicalAiAnchor(namespace, slug)
      .then((res) => {
        if (cancelled) return;
        setAnchor(res.anchor);
        setCommitSha(res.commitSha);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setAnchor(null);
        setCommitSha(null);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [namespace, slug]);

  const resolvedSplat = useMemo(() => spaceAnchorToRotundaSplatConfig(anchor), [anchor]);

  const handleCreateStarterAnchor = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const starterAnchor: SpaceAnchorManifestDto = {
        schemaVersion: "1.0.0",
        spaceId: `${namespace.replace(/^@/, "")}/${slug}`,
        visualScene: {
          kind: "splat",
          url: "/splats/warehouse.spz",
          position: [0, 0, 0],
          scale: 1,
        },
        physicsProxy: {
          floorZ: 0,
          gravity: [0, 0, -9.81],
        },
        anchors: {
          robotSpawn: { pos: [0, 0, 0] },
          goalZone: { id: "stand_target", pos: [0, 0, 0.34], radius: 0.45 },
          keepOutZones: [
            {
              id: "human_aisle",
              label: "Human Walkway Keep-Out",
              box: [
                [1.6, -1.5, 0],
                [2.4, 1.5, 1.8],
              ],
              minClearanceM: 0.15,
            },
          ],
        },
        requirementBindings: [
          { requirementId: "REQ-LOCO-01", gateKind: "min_base_height", threshold: 0.23 },
          { requirementId: "REQ-SAFE-01", gateKind: "min_keepout_clearance", threshold: 0.15 },
        ],
      };
      const saved = await putSpacePhysicalAiAnchor(namespace, slug, starterAnchor);
      setAnchor(saved.anchor);
      setCommitSha(saved.commitSha);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save space.anchor.json");
    } finally {
      setBusy(false);
    }
  }, [namespace, slug]);

  const handleRunVerify = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await verifySpacePhysicalAi(namespace, slug, {
        mjcfXml: DEFAULT_STARTER_QUADRUPED_MJCF,
        durationSec: 0.5,
        corners: [{ id: "heavy-payload", paramOverrides: { massScale: 1.4 } }],
      });
      setVerifyResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "MuJoCo-WASM verification failed");
    } finally {
      setBusy(false);
    }
  }, [namespace, slug]);

  if (!loaded) return null;
  if (!anchor && !canWrite) return null;

  return (
    <div
      style={{
        border: "1px solid var(--color-border-default)",
        borderRadius: "8px",
        background: "var(--color-canvas-default)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "10px 16px",
          borderBottom: "1px solid var(--color-border-default)",
          background: "var(--color-canvas-subtle)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <strong style={{ fontSize: "13px" }}>Physical AI Space Anchor (MuJoCo-WASM + Rotunda)</strong>
          {anchor ? (
            <Label variant="accent" sx={{ fontFamily: "var(--font-mono)" }}>
              {anchor.spaceId}
            </Label>
          ) : (
            <Label variant="secondary">Unanchored</Label>
          )}
        </div>
        {anchor ? (
          <Button size="small" variant="primary" disabled={busy || !canWrite} onClick={handleRunVerify}>
            {busy ? "Verifying…" : "Run MuJoCo-WASM Verification"}
          </Button>
        ) : (
          <Button size="small" variant="default" disabled={busy} onClick={handleCreateStarterAnchor}>
            {busy ? "Anchoring…" : "Anchor Space for Physical AI"}
          </Button>
        )}
      </div>

      <div style={{ padding: "12px 16px", fontSize: "12px", display: "flex", flexDirection: "column", gap: "8px" }}>
        {!anchor ? (
          <span style={{ color: "var(--color-fg-muted)" }}>
            Bind a 3D Gaussian Splat / facility backdrop to MuJoCo collision proxies, keep-out zones, and SysML v2
            requirement gates via <code>space.anchor.json</code>.
          </span>
        ) : (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", color: "var(--color-fg-muted)" }}>
              <span>
                Scene: <code>{resolvedSplat?.url ?? anchor.visualScene?.url ?? "procedural"}</code>
              </span>
              <span>
                Spawn: <code>[{anchor.anchors.robotSpawn.pos.join(", ")}]</code>
              </span>
              <span>Keep-out zones: {anchor.anchors.keepOutZones?.length ?? 0}</span>
              <span>Requirements: {anchor.requirementBindings?.length ?? 0}</span>
              {commitSha && (
                <span>
                  Commit: <code>{commitSha.slice(0, 8)}</code>
                </span>
              )}
            </div>

            {verifyResult && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: `1px solid ${verifyResult.passed ? "var(--color-success-emphasis, #1a7f37)" : "var(--color-danger-emphasis, #cf222e)"}`,
                  background: verifyResult.passed ? "rgba(46, 160, 67, 0.1)" : "rgba(248, 81, 73, 0.1)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                <div>
                  <strong>{verifyResult.passed ? "VERIFIED PASS" : "VERIFIED FAIL"}</strong> — Reward:{" "}
                  <code>{verifyResult.reward.toFixed(3)}</code> · Corners: {verifyResult.cornerResults.length}
                </div>
                {verifyResult.sysml2CommitId && (
                  <div style={{ color: "var(--color-fg-muted)" }}>
                    SysML v2 Commit: <code>{verifyResult.sysml2CommitId}</code>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {error && <div style={{ color: "var(--color-danger-fg, #cf222e)" }}>{error}</div>}
      </div>
    </div>
  );
};
