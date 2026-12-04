// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent } from "@modelscript/cad-viewer";
import { computeForwardKinematics, parseUrdf, type UrdfJoint, type UrdfRobot } from "@modelscript/urdf";
import React, { useEffect, useMemo, useState } from "react";

export interface UrdfJointSlidersOverlayProps {
  editorValue: string;
  baseComponents: CadComponent[];
  localSimulationData: Record<string, number | string>[] | null;
  colorMode: "dark" | "light";
  leftOffset?: number | undefined;
  topOffset?: number | undefined;
  onPosedComponentsChange: (components: CadComponent[] | null) => void;
}

type Rot9 = [number, number, number, number, number, number, number, number, number];

function rpyToRot9(x: number, y: number, z: number): Rot9 {
  const cr = Math.cos(x);
  const sr = Math.sin(x);
  const cp = Math.cos(y);
  const sp = Math.sin(y);
  const cy = Math.cos(z);
  const sy = Math.sin(z);
  return [
    cy * cp,
    cy * sp * sr - sy * cr,
    cy * sp * cr + sy * sr,
    sy * cp,
    sy * sp * sr + cy * cr,
    sy * sp * cr - cy * sr,
    -sp,
    cp * sr,
    cp * cr,
  ];
}

function mulRot9(a: Rot9, b: Rot9): Rot9 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

const Z_UP_TO_Y_UP: Rot9 = [1, 0, 0, 0, 0, 1, 0, -1, 0];

function rot9ToEulerXyz(r: Rot9): [number, number, number] {
  const sy = Math.max(-1, Math.min(1, r[2]));
  const y = Math.asin(sy);
  let x = 0;
  let z = 0;
  if (Math.abs(sy) < 0.999999) {
    x = Math.atan2(-r[5], r[8]);
    z = Math.atan2(-r[1], r[0]);
  } else {
    x = Math.atan2(r[7], r[4]);
    z = 0;
  }
  return [x, y, z];
}

function poseUrdfComponents(
  robot: UrdfRobot,
  baseComponents: CadComponent[],
  jointAngles: Record<string, number>,
): CadComponent[] {
  const basePoses = computeForwardKinematics(robot);
  const poses = computeForwardKinematics(robot, jointAngles);
  const visIndexByLink = new Map<string, number>();

  const RAD2DEG = 180 / Math.PI;
  return baseComponents.map((comp) => {
    const hashIdx = comp.name.indexOf("#");
    const linkName = hashIdx >= 0 ? comp.name.slice(0, hashIdx) : comp.name;
    const link = robot.links.get(linkName);
    const linkPose = poses.get(linkName);
    const basePose = basePoses.get(linkName);
    if (!link || !linkPose || !basePose) return comp;

    const visIdx = hashIdx >= 0 ? Number(comp.name.slice(hashIdx + 1)) || 0 : (visIndexByLink.get(linkName) ?? 0);
    visIndexByLink.set(linkName, visIdx + 1);
    const vis = link.visuals[visIdx] ?? link.visuals[0];

    const r = linkPose.rotation;
    let px: number;
    let py: number;
    let pz: number;
    let worldRot: Rot9;

    if (vis) {
      const lx = vis.origin?.xyz.x ?? 0;
      const ly = vis.origin?.xyz.y ?? 0;
      const lz = vis.origin?.xyz.z ?? 0;
      const lr = vis.origin?.rpy ?? { x: 0, y: 0, z: 0 };
      px = linkPose.position[0] + r[0] * lx + r[1] * ly + r[2] * lz;
      py = linkPose.position[1] + r[3] * lx + r[4] * ly + r[5] * lz;
      pz = linkPose.position[2] + r[6] * lx + r[7] * ly + r[8] * lz;
      worldRot = mulRot9(r, rpyToRot9(lr.x, lr.y, lr.z));
    } else {
      const br = basePose.rotation;
      const bp = basePose.position;
      const cpYUp = comp.cad.position ?? [0, 0, 0];
      // comp.cad.position is stored in Y-up [x, z, -y]; convert back to URDF Z-up before subtracting bp
      const cp: [number, number, number] = [cpYUp[0], -cpYUp[2], cpYUp[1]];
      const dx = cp[0] - bp[0];
      const dy = cp[1] - bp[1];
      const dz = cp[2] - bp[2];
      // Local offset in basePose frame via R_base^T * (cp - bp)
      const lx = br[0] * dx + br[3] * dy + br[6] * dz;
      const ly = br[1] * dx + br[4] * dy + br[7] * dz;
      const lz = br[2] * dx + br[5] * dy + br[8] * dz;
      px = linkPose.position[0] + r[0] * lx + r[1] * ly + r[2] * lz;
      py = linkPose.position[1] + r[3] * lx + r[4] * ly + r[5] * lz;
      pz = linkPose.position[2] + r[6] * lx + r[7] * ly + r[8] * lz;
      worldRot = r;
    }
    const euler = rot9ToEulerXyz(mulRot9(Z_UP_TO_Y_UP, worldRot));

    return {
      ...comp,
      cad: {
        ...comp.cad,
        position: [px, pz, -py],
        rotation: [euler[0] * RAD2DEG, euler[1] * RAD2DEG, euler[2] * RAD2DEG],
      },
    };
  });
}

function clampJointAngle(joint: UrdfJoint, value: number): number {
  const isPrismatic = joint.type === "prismatic";
  const min = joint.limits?.lower ?? (isPrismatic ? -0.5 : -Math.PI);
  const max = joint.limits?.upper ?? (isPrismatic ? 0.5 : Math.PI);
  return Math.max(min, Math.min(max, value));
}

function evaluateDemoGaitPose(joints: readonly UrdfJoint[], timeSec: number): Record<string, number> {
  const omega = Math.PI * 2 * 0.65; // ~0.65 Hz lively gait cycle
  const phase = omega * timeSec;
  const pose: Record<string, number> = {};

  for (let idx = 0; idx < joints.length; idx++) {
    const j = joints[idx]!;
    const n = j.name.toLowerCase();
    const isLeft = n.includes("left") || n.startsWith("l_");
    const isRight = n.includes("right") || n.startsWith("r_");
    const sideSign = isLeft ? 1 : isRight ? -1 : 1;

    let raw = 0;
    if (n.includes("hip") && n.includes("pitch")) {
      raw = 0.32 * sideSign * Math.sin(phase);
    } else if (n.includes("hip") && n.includes("roll")) {
      raw = 0.1 * Math.sin(phase);
    } else if (n.includes("hip") && n.includes("yaw")) {
      raw = 0.08 * sideSign * Math.cos(phase);
    } else if (n.includes("knee")) {
      const lift = Math.max(0, sideSign * Math.sin(phase));
      raw = 0.45 * lift;
    } else if (n.includes("ankle")) {
      raw = -0.22 * sideSign * Math.sin(phase);
    } else if ((n.includes("neck") || n.includes("head")) && n.includes("pitch")) {
      raw = 0.16 * Math.sin(phase * 2);
    } else if ((n.includes("neck") || n.includes("head")) && n.includes("yaw")) {
      raw = 0.28 * Math.sin(phase * 0.5);
    } else if ((n.includes("neck") || n.includes("head")) && n.includes("roll")) {
      raw = 0.1 * Math.cos(phase);
    } else if (n.includes("beak") || n.includes("jaw") || n.includes("mouth")) {
      raw = 0.09 * (0.5 + 0.5 * Math.sin(phase * 3));
    } else if (n.includes("antenna") || n.includes("ear")) {
      raw = 0.28 * Math.sin(phase * 2 + (isRight ? 0.45 : 0));
    } else {
      const isPrismatic = j.type === "prismatic";
      const min = j.limits?.lower ?? (isPrismatic ? -0.05 : -0.6);
      const max = j.limits?.upper ?? (isPrismatic ? 0.05 : 0.6);
      const mid = 0.5 * (min + max);
      const amp = 0.28 * (max - min);
      raw = mid + amp * Math.sin(phase + idx * 0.7);
    }

    pose[j.name] = clampJointAngle(j, raw);
  }
  return pose;
}

export const UrdfJointSlidersOverlay: React.FC<UrdfJointSlidersOverlayProps> = ({
  editorValue,
  baseComponents,
  localSimulationData,
  colorMode,
  leftOffset = 12,
  topOffset = 12,
  onPosedComponentsChange,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [jointAngles, setJointAngles] = useState<Record<string, number>>({});
  const [isPlaying, setIsPlaying] = useState(false);
  const [isDemoPlaying, setIsDemoPlaying] = useState(true);
  const [frameIdx, setFrameIdx] = useState(0);

  const robot = useMemo<UrdfRobot | null>(() => {
    if (!editorValue.trim()) return null;
    try {
      return parseUrdf(editorValue);
    } catch {
      return null;
    }
  }, [editorValue]);

  const movableJoints = useMemo<UrdfJoint[]>(() => {
    if (!robot) return [];
    const list: UrdfJoint[] = [];
    for (const j of robot.joints.values()) {
      if (j.type === "revolute" || j.type === "continuous" || j.type === "prismatic") {
        list.push(j);
      }
    }
    return list;
  }, [robot]);

  const simFrames = useMemo(() => {
    if (!localSimulationData || localSimulationData.length === 0 || movableJoints.length === 0) return [];
    const hasJointData = movableJoints.some((j) => `${j.name}.q` in localSimulationData[0]!);
    return hasJointData ? localSimulationData : [];
  }, [localSimulationData, movableJoints]);

  // Reset pose when robot text changes; start demo gait animation when no sim data is loaded
  useEffect(() => {
    setJointAngles({});
    setIsPlaying(false);
    setFrameIdx(0);
    setIsDemoPlaying(movableJoints.length > 0);
    onPosedComponentsChange(null);
  }, [robot, movableJoints.length, onPosedComponentsChange]);

  // Procedural demo gait animation loop when no simulation frames are active
  useEffect(() => {
    if (!isDemoPlaying || simFrames.length > 0 || movableJoints.length === 0) return;
    const startMs = performance.now();
    const timer = window.setInterval(() => {
      const elapsedSec = (performance.now() - startMs) / 1000;
      setJointAngles(evaluateDemoGaitPose(movableJoints, elapsedSec));
    }, 33);
    return () => window.clearInterval(timer);
  }, [isDemoPlaying, simFrames.length, movableJoints]);

  // Step playback timer across simulation frames
  useEffect(() => {
    if (!isPlaying || simFrames.length === 0) return;
    const timer = window.setInterval(() => {
      setFrameIdx((prev) => (prev + 1) % simFrames.length);
    }, 33);
    return () => window.clearInterval(timer);
  }, [isPlaying, simFrames.length]);

  // Apply simulation frame to jointAngles when playing or scrubbing
  useEffect(() => {
    if (simFrames.length === 0) return;
    if (!isPlaying && frameIdx === 0) return;
    const row = simFrames[Math.min(frameIdx, simFrames.length - 1)];
    if (!row) return;
    const next: Record<string, number> = {};
    for (const j of movableJoints) {
      const val = row[`${j.name}.q`];
      if (typeof val === "number" && Number.isFinite(val)) {
        next[j.name] = val;
      }
    }
    setJointAngles(next);
  }, [frameIdx, isPlaying, simFrames, movableJoints]);

  // Recompute forward kinematics whenever jointAngles or baseComponents change
  useEffect(() => {
    if (!robot || baseComponents.length === 0) {
      onPosedComponentsChange(null);
      return;
    }
    if (Object.keys(jointAngles).length === 0) {
      onPosedComponentsChange(null);
      return;
    }
    onPosedComponentsChange(poseUrdfComponents(robot, baseComponents, jointAngles));
  }, [robot, baseComponents, jointAngles, onPosedComponentsChange]);

  if (movableJoints.length === 0) return null;

  const isDark = colorMode === "dark";
  const bg = isDark ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.92)";
  const border = isDark ? "rgba(148, 163, 184, 0.25)" : "rgba(15, 23, 42, 0.14)";
  const textPrimary = isDark ? "#f1f5f9" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";

  return (
    <div
      className="urdf-joint-sliders-overlay"
      data-testid="urdf-joint-sliders-overlay"
      style={{
        position: "absolute",
        left: leftOffset,
        top: topOffset,
        zIndex: 12,
        width: collapsed ? "auto" : 272,
        maxHeight: "55%",
        display: "flex",
        flexDirection: "column",
        borderRadius: 12,
        border: `1px solid ${border}`,
        background: bg,
        backdropFilter: "blur(14px)",
        color: textPrimary,
        fontSize: 12,
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 10px",
          borderBottom: collapsed ? "none" : `1px solid ${border}`,
        }}
      >
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          style={{
            background: "transparent",
            border: "none",
            padding: 0,
            color: textPrimary,
            fontWeight: 600,
            fontSize: 12,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <span>{collapsed ? "▸" : "▾"}</span>
          <span>Joint Pose ({movableJoints.length})</span>
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {simFrames.length === 0 && (
            <button
              type="button"
              onClick={() => setIsDemoPlaying((p) => !p)}
              style={{
                background: isDemoPlaying
                  ? "var(--ms-brand-soft, var(--bgColor-accent-muted, rgba(9, 105, 218, 0.14)))"
                  : "transparent",
                border: `1px solid ${
                  isDemoPlaying ? "var(--ms-focus-border, var(--ms-brand, var(--borderColor-default)))" : border
                }`,
                borderRadius: 5,
                padding: "2px 7px",
                color: textPrimary,
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {isDemoPlaying ? "Pause" : "Animate"}
            </button>
          )}
          {!collapsed && (
            <button
              type="button"
              onClick={() => {
                setIsPlaying(false);
                setIsDemoPlaying(false);
                setFrameIdx(0);
                setJointAngles({});
              }}
              style={{
                background: "transparent",
                border: `1px solid ${border}`,
                borderRadius: 5,
                padding: "2px 7px",
                color: textMuted,
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div style={{ padding: "8px 10px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
          {simFrames.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                paddingBottom: 6,
                borderBottom: `1px solid ${border}`,
              }}
            >
              <button
                type="button"
                onClick={() => setIsPlaying((p) => !p)}
                style={{
                  border: `1px solid ${border}`,
                  borderRadius: 5,
                  background: "transparent",
                  color: textPrimary,
                  padding: "2px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {isPlaying ? "Pause" : "Play"}
              </button>
              <input
                type="range"
                min={0}
                max={Math.max(0, simFrames.length - 1)}
                step={1}
                value={frameIdx}
                onChange={(e) => {
                  setIsPlaying(false);
                  setFrameIdx(Number(e.target.value));
                }}
                aria-label="URDF simulation timeline"
                style={{ flex: 1, minWidth: 0 }}
              />
            </div>
          )}

          {movableJoints.map((j) => {
            const isPrismatic = j.type === "prismatic";
            const min = j.limits?.lower ?? (isPrismatic ? -1 : -Math.PI);
            const max = j.limits?.upper ?? (isPrismatic ? 1 : Math.PI);
            const val = jointAngles[j.name] ?? 0;
            const unit = isPrismatic ? "m" : "rad";
            return (
              <label key={j.name} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                  <span style={{ fontWeight: 500 }}>{j.name}</span>
                  <span style={{ color: textMuted, fontFamily: "monospace" }}>
                    {val.toFixed(2)} {unit}
                  </span>
                </div>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={(max - min) / 100 || 0.01}
                  value={val}
                  onChange={(e) => {
                    const nextVal = Number(e.target.value);
                    setIsPlaying(false);
                    setIsDemoPlaying(false);
                    setJointAngles((prev) => ({ ...prev, [j.name]: nextVal }));
                  }}
                />
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
};
