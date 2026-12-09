// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — MuJoCo-WASM & Deterministic Analytic Multibody Runtime.
 *
 * Provides `MujocoWasmSession` and `runMujocoRollout` for Physical AI RLVR:
 *   - Supports Emscripten-compiled `mujoco-js` WASM modules via `registerMujocoWasmLoader()`
 *     or dynamic `import("mujoco-js")` with sanitized MEMFS mounting.
 *   - Includes a deterministic zero-dependency analytic articulated rigid-body + penalty
 *     contact fallback (`"analytic"`) so RLVR verification, unit tests, and browser previews
 *     work reproducibly offline and in CI with zero external binary dependencies.
 */

import type { ArenaSimulationResult } from "../core/arena-sim-types.js";
import { importONNXToROM } from "../surrogates/onnx-importer.js";
import type { TrainedROM } from "../surrogates/rom-trainer.js";
import { SampledPolicyController } from "../surrogates/sampled-policy-block.js";
import type { SpaceAnchorManifest, SpaceKeepOutZone } from "./space-anchor.js";
import { composeAnchoredMjcf } from "./space-anchor.js";

// ── MuJoCo WASM Module Interface (compatible with Emscripten mujoco-js) ──

export interface MujocoWasmFs {
  mkdir?(path: string): void;
  mount?(type: unknown, opts: Record<string, unknown>, mountpoint: string): void;
  filesystems?: { MEMFS?: unknown } | undefined;
  writeFile(path: string, data: string | Uint8Array): void;
  unlink?(path: string): void;
}

export interface MujocoDoubleBuffer {
  GetElementCount(): number;
  GetPointer(): number;
  GetView(): Float64Array;
  delete(): void;
}

export interface MujocoWasmModel {
  nq: number;
  nv: number;
  nu: number;
  na?: number | undefined;
  nbody: number;
  njnt: number;
  ngeom: number;
  body_mass: Float64Array;
  geom_friction?: Float64Array | undefined;
  dof_damping?: Float64Array | undefined;
  actuator_gear?: Float64Array | undefined;
  jnt_type?: Int32Array | undefined;
  jnt_qposadr?: Int32Array | undefined;
  jnt_dofadr?: Int32Array | undefined;
  opt: {
    timestep: number;
    gravity: Float64Array | number[];
  };
  name_bodyadr?: Int32Array | undefined;
  name_jntadr?: Int32Array | undefined;
  name_actuatoradr?: Int32Array | undefined;
  names?: Uint8Array | Int8Array | undefined;
  delete?(): void;
}

export interface MujocoWasmContact {
  pos?: number[] | Float64Array;
  dist?: number;
  geom1?: number;
  geom2?: number;
}

export interface MujocoWasmData {
  time: number;
  qpos: Float64Array;
  qvel: Float64Array;
  ctrl: Float64Array;
  act?: Float64Array | undefined;
  xpos: Float64Array;
  xquat: Float64Array;
  xfrc_applied?: Float64Array | undefined;
  qfrc_actuator?: Float64Array | undefined;
  ncon?: number | undefined;
  contact?:
    | MujocoWasmContact[]
    | { length?: number; size?(): number; get(i: number): MujocoWasmContact }
    | undefined;
  delete?(): void;
}

export interface MujocoWasmModule {
  FS: MujocoWasmFs;
  MjModel: {
    loadFromXML?(path: string): MujocoWasmModel;
    mj_loadXML?(path: string): MujocoWasmModel;
  };
  MjData: new (model: MujocoWasmModel) => MujocoWasmData;
  DoubleBuffer?: {
    new (elementCount: number): MujocoDoubleBuffer;
    FromArray(array: ArrayLike<number>): MujocoDoubleBuffer;
  };
  mj_step(model: MujocoWasmModel, data: MujocoWasmData): void;
  mj_forward(model: MujocoWasmModel, data: MujocoWasmData): void;
  mj_resetData(model: MujocoWasmModel, data: MujocoWasmData): void;
  mj_stateSize?(model: MujocoWasmModel, sig: number): number;
  mj_getState(model: MujocoWasmModel, data: MujocoWasmData, state: Float64Array | MujocoDoubleBuffer, sig: number): void;
  mj_setState(model: MujocoWasmModel, data: MujocoWasmData, state: Float64Array | MujocoDoubleBuffer, sig: number): void;
  mj_id2name?(model: MujocoWasmModel, objtype: number, id: number): string;
  mj_name2id?(model: MujocoWasmModel, objtype: number, name: string): number;
  mjd_transitionFD?(
    model: MujocoWasmModel,
    data: MujocoWasmData,
    eps: number,
    flgCentered: boolean,
    A: unknown,
    B: unknown,
    C: unknown,
    D: unknown,
  ): void;
  rolloutTrajectory?(
    model: MujocoWasmModel,
    data: MujocoWasmData,
    ctrlSeq: unknown,
    nSteps: number,
    outQpos: unknown,
    outQvel: unknown,
    outXpos: unknown,
  ): void;
  rolloutMlpPolicy?(
    model: MujocoWasmModel,
    data: MujocoWasmData,
    weights: unknown,
    biases: unknown,
    layerDims: unknown,
    layerActivations: unknown,
    obsFlags: number,
    extraObs: unknown,
    obsMean: unknown,
    obsInvStd: unknown,
    actionScale: unknown,
    actionOffset: unknown,
    ctrlMin: unknown,
    ctrlMax: unknown,
    delaySteps: number,
    nSteps: number,
    substeps: number,
    outQpos: unknown,
    outQvel: unknown,
    outCtrl: unknown,
    outXpos: unknown,
  ): void;
  linearizeTrajectoryFD?(
    model: MujocoWasmModel,
    data: MujocoWasmData,
    qposSeq: unknown,
    qvelSeq: unknown,
    ctrlSeq: unknown,
    nSteps: number,
    eps: number,
    flgCentered: boolean,
    outA: unknown,
    outB: unknown,
  ): void;
  mjtState?: { mjSTATE_FULLPHYSICS?: number | { value: number } } | undefined;
  mjtObj?:
    | {
        mjOBJ_BODY?: number | { value: number };
        mjOBJ_JOINT?: number | { value: number };
        mjOBJ_SITE?: number | { value: number };
      }
    | undefined;
}

let registeredWasmLoader: (() => Promise<MujocoWasmModule>) | null = null;
let cachedMujocoPromise: Promise<MujocoWasmModule | null> | null = null;
let nextGeomFallbackId = 0;
let nextMujocoSessionId = 1;

export function registerMujocoWasmLoader(loader: (() => Promise<MujocoWasmModule>) | null): void {
  registeredWasmLoader = loader;
}

export function getRegisteredMujocoWasmLoader(): (() => Promise<MujocoWasmModule>) | null {
  return registeredWasmLoader;
}

// ── Public Rollout & Telemetry Types ──

export interface MujocoDomainRandomization {
  massScale?: number | undefined;
  frictionScale?: number | undefined;
  dampingScale?: number | undefined;
  actuatorGearScale?: number | undefined;
  gravity?: [number, number, number] | undefined;
  gravityZ?: number | undefined;
  pushBody?: string | undefined;
  pushForce?: [number, number, number] | undefined;
  pushStartSec?: number | undefined;
  pushDurationSec?: number | undefined;
}

export interface MujocoContactSample {
  time: number;
  geomA: string;
  geomB: string;
  point: [number, number, number];
  normalForceN: number;
  penetrationM: number;
}

export interface MujocoBodyPose {
  name: string;
  pos: [number, number, number];
  /** Quaternion [w, x, y, z] */
  quat: [number, number, number, number];
}

export interface MujocoClearanceSample {
  id: string;
  time: number;
  partA: string;
  partB: string;
  pointA: [number, number, number];
  pointB: [number, number, number];
  distance: number;
  requiredClearance: number;
  isViolation: boolean;
}

export interface MujocoPdControllerSpec {
  kp: number;
  kd: number;
  targetPositions?: Record<string, number> | number[] | undefined;
  torqueLimitNm?: number | undefined;
}

export interface MujocoOnnxPolicySpec {
  onnxBytes?: Uint8Array | undefined;
  rom?: TrainedROM | undefined;
  name?: string | undefined;
  samplePeriod?: number | undefined;
  commandDelay?: number | undefined;
  actionScale?: number | number[] | undefined;
  actionOffset?: number | number[] | undefined;
  kp?: number | undefined;
  kd?: number | undefined;
  torqueLimitNm?: number | undefined;
  buildObs?:
    | ((obs: {
        time: number;
        qpos: number[];
        qvel: number[];
        jointNames: string[];
        bodyPoses: MujocoBodyPose[];
      }) => number[])
    | undefined;
}

export interface MujocoExternalWrenchSpec {
  bodyName: string;
  startSec: number;
  endSec: number;
  force: [number, number, number];
  torque?: [number, number, number] | undefined;
}

export interface MujocoRolloutConfig {
  mjcfXml: string;
  assets?: Record<string, string | Uint8Array> | undefined;
  spaceAnchor?: SpaceAnchorManifest | undefined;
  backend?: "auto" | "wasm" | "analytic" | undefined;
  durationSec?: number | undefined;
  dt?: number | undefined;
  substeps?: number | undefined;
  randomization?: MujocoDomainRandomization | undefined;
  controller?:
    | MujocoPdControllerSpec
    | ((obs: {
        time: number;
        qpos: number[];
        qvel: number[];
        jointNames: string[];
        bodyPoses: MujocoBodyPose[];
        backendUsed?: "wasm" | "analytic";
        hasPositionActuators?: boolean;
      }) => number[])
    | undefined;
  onnxPolicy?: MujocoOnnxPolicySpec | undefined;
  externalWrenches?: MujocoExternalWrenchSpec[] | undefined;
}

export interface MujocoStateSnapshot {
  backend: "wasm" | "analytic";
  time: number;
  qpos: number[];
  qvel: number[];
  rawWasmState?: number[] | undefined;
}

export interface MujocoStepOutput {
  time: number;
  qpos: Float64Array;
  qvel: Float64Array;
  bodyPoses: MujocoBodyPose[];
  contacts: MujocoContactSample[];
  peakContactForceN: number;
  peakTorqueNm: number;
  minKeepOutDistanceM: number;
  closestKeepOut?: MujocoClearanceSample | undefined;
}

export interface MujocoRolloutResult extends ArenaSimulationResult {
  backendUsed: "wasm" | "analytic";
  fallbackReason?: string | undefined;
  bodyNames: string[];
  jointNames: string[];
  /** Per-timestep poses: bodyPoses[timeIdx][bodyIdx] */
  bodyPoses: MujocoBodyPose[][];
  contacts: MujocoContactSample[];
  clearanceHistory: MujocoClearanceSample[];
  minKeepOutDistanceM: number;
  peakContactForceN: number;
  peakTorqueNm: number;
  totalEnergyJ: number;
  finalBasePos: [number, number, number];
  finalStateSnapshot: MujocoStateSnapshot;
}

// ── Path Sanitization for Emscripten MEMFS ──

function sanitizeMemfsAssetPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error("Invalid asset path: must be a non-empty relative path.");
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid asset path '${rawPath}': null bytes are not allowed.`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Unsafe asset path '${rawPath}': absolute paths are forbidden in MEMFS.`);
  }
  const segs = rawPath.split(/[\\/]/);
  if (segs.some((s) => s === "..")) {
    throw new Error(`Unsafe asset path '${rawPath}': '..' traversal is forbidden in MEMFS.`);
  }
  const clean = segs.filter((s) => s.length > 0 && s !== ".").join("/");
  if (!clean) {
    throw new Error(`Invalid asset path '${rawPath}'.`);
  }
  return clean;
}

// ── Minimal Deterministic MJCF Parser for Analytic Engine & Metadata ──

interface ParsedGeom {
  name: string;
  type: "plane" | "box" | "sphere" | "capsule" | "cylinder";
  pos: [number, number, number];
  size: [number, number, number];
  friction: number;
}

interface ParsedJoint {
  name: string;
  type: "hinge" | "slide";
  pos: [number, number, number];
  axis: [number, number, number];
  range: [number, number];
  damping: number;
  armature: number;
  kp: number;
  kd: number;
  gear: number;
  forceRange?: [number, number] | undefined;
  bodyIndex: number;
}

interface ParsedBody {
  name: string;
  parentIndex: number;
  localPos: [number, number, number];
  mass: number;
  inertia: [number, number, number];
  hasFreeJoint: boolean;
  geoms: ParsedGeom[];
  jointIndices: number[];
}

interface ParsedMjcf {
  modelName: string;
  timestep: number;
  gravity: [number, number, number];
  floorZ: number;
  staticBoxes: Array<{ name: string; min: [number, number, number]; max: [number, number, number]; friction: number }>;
  bodies: ParsedBody[];
  joints: ParsedJoint[];
  actuatorNames: string[];
  hasPositionActuators: boolean;
  defaultKp: number;
  defaultKd: number;
  defaultDamping: number;
  defaultFriction: number;
}

function getAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function parseNums(raw: string | undefined, fallback: number[]): number[] {
  if (!raw) return [...fallback];
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((v) => Number.parseFloat(v));
  return fallback.map((fb, i) => (Number.isFinite(parts[i]) ? parts[i]! : fb));
}

function parseMjcfForAnalytic(xml: string, anchor?: SpaceAnchorManifest): ParsedMjcf {
  const mujocoMatch = /<mujoco\b([^>]*)>/i.exec(xml);
  const modelName = getAttr(mujocoMatch?.[1] ?? "", "model") ?? "mujoco_model";

  const optMatch = /<option\b([^>]*)>/i.exec(xml);
  const optAttrs = optMatch?.[1] ?? "";
  const timestep = Math.max(1e-4, Number.parseFloat(getAttr(optAttrs, "timestep") ?? "0.005") || 0.005);
  const gravRaw = parseNums(getAttr(optAttrs, "gravity"), anchor?.physicsProxy.gravity ?? [0, 0, -9.81]);
  const gravity: [number, number, number] = [gravRaw[0]!, gravRaw[1]!, gravRaw[2]!];

  // Defaults
  let defaultKp = 20;
  let defaultKd = 2;
  let defaultDamping = 0.5;
  let defaultArmature = 0.01;
  let defaultFriction = 0.9;
  let defaultForceRange: [number, number] | undefined;
  const jointDefRe = /<joint\b([^>]*)>/gi;
  const defBlockMatch = /<default\b[^>]*>([\s\S]*?)<\/default>/i.exec(xml);
  if (defBlockMatch) {
    const defInner = defBlockMatch[1] ?? "";
    const jMatch = jointDefRe.exec(defInner);
    if (jMatch) {
      defaultDamping = Number.parseFloat(getAttr(jMatch[1]!, "damping") ?? "") || defaultDamping;
      defaultArmature = Number.parseFloat(getAttr(jMatch[1]!, "armature") ?? "") || defaultArmature;
    }
    const gMatch = /<geom\b([^>]*)>/i.exec(defInner);
    if (gMatch) {
      const f = parseNums(getAttr(gMatch[1]!, "friction"), [defaultFriction]);
      defaultFriction = f[0]!;
    }
    const pMatch = /<position\b([^>]*)>/i.exec(defInner);
    if (pMatch) {
      defaultKp = Number.parseFloat(getAttr(pMatch[1]!, "kp") ?? "") || defaultKp;
      defaultKd = Number.parseFloat(getAttr(pMatch[1]!, "kv") ?? getAttr(pMatch[1]!, "kd") ?? "") || defaultKd;
      const frAttr = getAttr(pMatch[1]!, "forcerange");
      if (frAttr) {
        const fr = parseNums(frAttr, [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]);
        if (Number.isFinite(fr[0]) && Number.isFinite(fr[1]) && fr[0]! < fr[1]!) {
          defaultForceRange = [fr[0]!, fr[1]!];
        }
      }
    }
  }

  // Extract actuator config
  const actuatorMap = new Map<
    string,
    { name: string; gear: number; kp?: number; kd?: number; forceRange?: [number, number] }
  >();
  const actuatorNames: string[] = [];
  let hasPositionActuators = false;
  const actBlock = /<actuator\b[^>]*>([\s\S]*?)<\/actuator>/i.exec(xml);
  if (actBlock) {
    const actTagRe = /<(motor|position|velocity|general)\b([^>]*?)\/?>/gi;
    let am: RegExpExecArray | null;
    while ((am = actTagRe.exec(actBlock[1]!)) !== null) {
      const tag = am[1]!.toLowerCase();
      if (tag === "position") {
        hasPositionActuators = true;
      }
      const attrs = am[2]!;
      const joint = getAttr(attrs, "joint") ?? "";
      const name = getAttr(attrs, "name") ?? (joint ? `act_${joint}` : `act_${actuatorNames.length}`);
      const gear = Number.parseFloat(getAttr(attrs, "gear") ?? "1") || 1;
      const kpAttr = getAttr(attrs, "kp");
      const kdAttr = getAttr(attrs, "kv") ?? getAttr(attrs, "kd");
      const frAttr = getAttr(attrs, "forcerange");
      let forceRange = defaultForceRange;
      if (frAttr) {
        const fr = parseNums(frAttr, [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]);
        if (Number.isFinite(fr[0]) && Number.isFinite(fr[1]) && fr[0]! < fr[1]!) {
          forceRange = [fr[0]!, fr[1]!];
        }
      }
      actuatorNames.push(name);
      if (joint) {
        actuatorMap.set(joint, {
          name,
          gear,
          ...(kpAttr !== undefined ? { kp: Number.parseFloat(kpAttr) } : {}),
          ...(kdAttr !== undefined ? { kd: Number.parseFloat(kdAttr) } : {}),
          ...(forceRange ? { forceRange } : {}),
        });
      } else if (tag === "motor") {
        actuatorMap.set(name, { name, gear, ...(forceRange ? { forceRange } : {}) });
      }
    }
  }

  let floorZ = anchor?.physicsProxy.floorZ ?? 0;
  const staticBoxes: ParsedMjcf["staticBoxes"] = [];
  const bodies: ParsedBody[] = [];
  const joints: ParsedJoint[] = [];

  const wbMatch = /<worldbody\b[^>]*>([\s\S]*?)<\/worldbody>/i.exec(xml);
  const wbContent = wbMatch?.[1] ?? "";

  // Tokenize tags inside <worldbody> preserving body nesting
  const tagRe = /<(\/?)([a-zA-Z0-9_]+)\b([^>]*?)(\/?)>/g;
  const bodyStack: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(wbContent)) !== null) {
    const isClose = m[1] === "/";
    const tag = m[2]!.toLowerCase();
    const attrs = m[3] ?? "";
    const isSelfClose = m[4] === "/";

    if (tag === "body") {
      if (isClose) {
        bodyStack.pop();
        continue;
      }
      const parentIndex = bodyStack.length > 0 ? bodyStack[bodyStack.length - 1]! : -1;
      const name = getAttr(attrs, "name") ?? `body_${bodies.length}`;
      const lp = parseNums(getAttr(attrs, "pos"), [0, 0, 0]);
      const bodyIdx = bodies.length;
      bodies.push({
        name,
        parentIndex,
        localPos: [lp[0]!, lp[1]!, lp[2]!],
        mass: 1.0,
        inertia: [0.05, 0.05, 0.05],
        hasFreeJoint: false,
        geoms: [],
        jointIndices: [],
      });
      if (!isSelfClose) {
        bodyStack.push(bodyIdx);
      }
      continue;
    }

    if (isClose) continue;
    const currentBodyIdx = bodyStack.length > 0 ? bodyStack[bodyStack.length - 1]! : -1;

    if (tag === "freejoint" && currentBodyIdx >= 0) {
      bodies[currentBodyIdx]!.hasFreeJoint = true;
    } else if (tag === "inertial" && currentBodyIdx >= 0) {
      const mass = Number.parseFloat(getAttr(attrs, "mass") ?? "");
      if (Number.isFinite(mass) && mass > 0) {
        bodies[currentBodyIdx]!.mass = mass;
      }
      const diag = parseNums(getAttr(attrs, "diaginertia"), [0.05, 0.05, 0.05]);
      bodies[currentBodyIdx]!.inertia = [
        Math.max(1e-4, diag[0]!),
        Math.max(1e-4, diag[1]!),
        Math.max(1e-4, diag[2]!),
      ];
    } else if (tag === "joint" && currentBodyIdx >= 0) {
      const jTypeRaw = (getAttr(attrs, "type") ?? "hinge").toLowerCase();
      if (jTypeRaw === "free") {
        bodies[currentBodyIdx]!.hasFreeJoint = true;
        continue;
      }
      const jName = getAttr(attrs, "name") ?? `joint_${joints.length}`;
      const jPos = parseNums(getAttr(attrs, "pos"), [0, 0, 0]);
      const jAxis = parseNums(getAttr(attrs, "axis"), [0, 1, 0]);
      const jRange = parseNums(getAttr(attrs, "range"), [-Math.PI, Math.PI]);
      const damping = Number.parseFloat(getAttr(attrs, "damping") ?? "") || defaultDamping;
      const armature = Number.parseFloat(getAttr(attrs, "armature") ?? "") || defaultArmature;
      const act = actuatorMap.get(jName);
      const jIdx = joints.length;
      joints.push({
        name: jName,
        type: jTypeRaw === "slide" ? "slide" : "hinge",
        pos: [jPos[0]!, jPos[1]!, jPos[2]!],
        axis: [jAxis[0]!, jAxis[1]!, jAxis[2]!],
        range: [jRange[0]!, jRange[1]!],
        damping,
        armature,
        kp: act?.kp ?? defaultKp,
        kd: act?.kd ?? defaultKd,
        gear: act?.gear ?? 1.0,
        forceRange: act?.forceRange ?? defaultForceRange,
        bodyIndex: currentBodyIdx,
      });
      bodies[currentBodyIdx]!.jointIndices.push(jIdx);
    } else if (tag === "geom") {
      const gName = getAttr(attrs, "name") ?? `geom_${currentBodyIdx}_${nextGeomFallbackId++}`;
      const gTypeRaw = (getAttr(attrs, "type") ?? "sphere").toLowerCase();
      const gType: ParsedGeom["type"] =
        gTypeRaw === "plane" || gTypeRaw === "box" || gTypeRaw === "capsule" || gTypeRaw === "cylinder"
          ? gTypeRaw
          : "sphere";
      const gPos = parseNums(getAttr(attrs, "pos"), [0, 0, 0]);
      const gSize = parseNums(getAttr(attrs, "size"), [0.05, 0.05, 0.05]);
      const gFriction = parseNums(getAttr(attrs, "friction"), [defaultFriction])[0]!;

      if (currentBodyIdx < 0) {
        if (gType === "plane") {
          floorZ = gPos[2]!;
        } else if (gType === "box") {
          staticBoxes.push({
            name: gName,
            min: [gPos[0]! - gSize[0]!, gPos[1]! - gSize[1]!, gPos[2]! - gSize[2]!],
            max: [gPos[0]! + gSize[0]!, gPos[1]! + gSize[1]!, gPos[2]! + gSize[2]!],
            friction: gFriction,
          });
        }
      } else {
        bodies[currentBodyIdx]!.geoms.push({
          name: gName,
          type: gType,
          pos: [gPos[0]!, gPos[1]!, gPos[2]!],
          size: [gSize[0]!, gSize[1]!, gSize[2]!],
          friction: gFriction,
        });
      }
    }
  }

  // Fallback body if MJCF had world-level geoms only
  if (bodies.length === 0) {
    bodies.push({
      name: "root",
      parentIndex: -1,
      localPos: anchor?.anchors.robotSpawn.pos ?? [0, 0, 0.3],
      mass: 1.0,
      inertia: [0.05, 0.05, 0.05],
      hasFreeJoint: true,
      geoms: [{ name: "root_geom", type: "sphere", pos: [0, 0, 0], size: [0.05, 0.05, 0.05], friction: defaultFriction }],
      jointIndices: [],
    });
  }

  return {
    modelName,
    timestep,
    gravity,
    floorZ,
    staticBoxes,
    bodies,
    joints,
    actuatorNames: actuatorNames.length > 0 ? actuatorNames : joints.map((j) => j.name),
    hasPositionActuators,
    defaultKp,
    defaultKd,
    defaultDamping,
    defaultFriction,
  };
}

// ── Math & Keep-Out Helpers ──

function eulerToQuatWxyz(roll: number, pitch: number, yaw: number): [number, number, number, number] {
  const cr = Math.cos(roll * 0.5);
  const sr = Math.sin(roll * 0.5);
  const cp = Math.cos(pitch * 0.5);
  const sp = Math.sin(pitch * 0.5);
  const cy = Math.cos(yaw * 0.5);
  const sy = Math.sin(yaw * 0.5);
  return [
    cr * cp * cy + sr * sp * sy,
    sr * cp * cy - cr * sp * sy,
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
  ];
}

function rotateVecByQuatWxyz(
  q: readonly [number, number, number, number],
  v: readonly [number, number, number],
): [number, number, number] {
  const [w, qx, qy, qz] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + w * tx + (qy * tz - qz * ty),
    vy + w * ty + (qz * tx - qx * tz),
    vz + w * tz + (qx * ty - qy * tx),
  ];
}

function axisAngleToQuatWxyz(axis: readonly [number, number, number], angle: number): [number, number, number, number] {
  const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const ax = axis[0] / len;
  const ay = axis[1] / len;
  const az = axis[2] / len;
  const half = angle * 0.5;
  const s = Math.sin(half);
  return [Math.cos(half), ax * s, ay * s, az * s];
}

function mulQuatWxyz(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

function closestPointOnBox(
  p: readonly [number, number, number],
  minB: readonly [number, number, number],
  maxB: readonly [number, number, number],
): [number, number, number] {
  return [
    Math.max(minB[0], Math.min(maxB[0], p[0])),
    Math.max(minB[1], Math.min(maxB[1], p[1])),
    Math.max(minB[2], Math.min(maxB[2], p[2])),
  ];
}

function evaluateKeepOutClearance(
  time: number,
  bodyPoses: readonly MujocoBodyPose[],
  zones: readonly SpaceKeepOutZone[] | undefined,
): { minDistance: number; closest?: MujocoClearanceSample | undefined } {
  if (!zones || zones.length === 0 || bodyPoses.length === 0) {
    return { minDistance: Number.POSITIVE_INFINITY };
  }
  let minDistance = Number.POSITIVE_INFINITY;
  let closest: MujocoClearanceSample | undefined;

  for (const body of bodyPoses) {
    if (body.name === "world") continue;
    for (const zone of zones) {
      const [bMin, bMax] = zone.box;
      const c = closestPointOnBox(body.pos, bMin, bMax);
      const dist = Math.hypot(body.pos[0] - c[0], body.pos[1] - c[1], body.pos[2] - c[2]);
      const req = zone.minClearanceM ?? 0.05;
      if (dist < minDistance) {
        minDistance = dist;
        closest = {
          id: `${zone.id}@${time.toFixed(3)}`,
          time,
          partA: body.name,
          partB: zone.id,
          pointA: body.pos,
          pointB: c,
          distance: dist,
          requiredClearance: req,
          isViolation: dist < req,
        };
      }
    }
  }
  return { minDistance, closest };
}

function readCString(names: Uint8Array | Int8Array | undefined, offset: number | undefined): string {
  if (!names || offset === undefined || offset < 0 || offset >= names.length) return "";
  let end = offset;
  while (end < names.length && names[end] !== 0) end++;
  const view = new Uint8Array(names.buffer, names.byteOffset + offset, end - offset);
  return new TextDecoder().decode(view);
}

// ── MujocoWasmSession ──

export class MujocoWasmSession {
  readonly backendUsed: "wasm" | "analytic";
  readonly fallbackReason?: string | undefined;
  readonly jointNames: string[];
  readonly bodyNames: string[];
  readonly actuatorNames: string[];
  readonly jointQposOffset: number;
  readonly jointQvelOffset: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly na: number;
  readonly nsensordata: number;

  private readonly parsed: ParsedMjcf;
  private readonly keepOutZones: readonly SpaceKeepOutZone[] | undefined;
  private readonly wasmMod?: MujocoWasmModule | undefined;
  private readonly wasmModel?: MujocoWasmModel | undefined;
  private readonly wasmData?: MujocoWasmData | undefined;
  private readonly mountedPaths: string[] = [];

  // Analytic engine state
  private time = 0;
  private dt: number;
  private basePos: [number, number, number] = [0, 0, 0.3];
  private baseVel: [number, number, number] = [0, 0, 0];
  private baseEuler: [number, number, number] = [0, 0, 0]; // roll, pitch, yaw
  private baseAngVel: [number, number, number] = [0, 0, 0];
  private jPos: Float64Array = new Float64Array(0);
  private jVel: Float64Array = new Float64Array(0);
  private initBasePos: [number, number, number] = [0, 0, 0.3];
  private initBaseQuat: [number, number, number, number] = [1, 0, 0, 0];

  // Randomization multipliers
  private massScale = 1.0;
  private frictionScale = 1.0;
  private dampingScale = 1.0;
  private gearScale = 1.0;
  private gravity: [number, number, number];
  private baseMassOrig: Float64Array | null = null;
  private baseFrictionOrig: Float64Array | null = null;
  private baseDampingOrig: Float64Array | null = null;
  private baseGearOrig: Float64Array | null = null;
  private pendingWrenches = new Map<string, { force: [number, number, number]; torque: [number, number, number] }>();
  private disposed = false;

  private constructor(opts: {
    parsed: ParsedMjcf;
    keepOutZones?: readonly SpaceKeepOutZone[] | undefined;
    dt?: number | undefined;
    backendUsed: "wasm" | "analytic";
    fallbackReason?: string | undefined;
    wasmMod?: MujocoWasmModule | undefined;
    wasmModel?: MujocoWasmModel | undefined;
    wasmData?: MujocoWasmData | undefined;
    mountedPaths?: string[] | undefined;
  }) {
    this.parsed = opts.parsed;
    this.keepOutZones = opts.keepOutZones;
    this.backendUsed = opts.backendUsed;
    this.fallbackReason = opts.fallbackReason;
    this.wasmMod = opts.wasmMod;
    this.wasmModel = opts.wasmModel;
    this.wasmData = opts.wasmData;
    if (opts.mountedPaths) {
      this.mountedPaths.push(...opts.mountedPaths);
    }

    this.dt = opts.dt ?? opts.parsed.timestep;
    this.gravity = [...opts.parsed.gravity] as [number, number, number];

    if (opts.backendUsed === "wasm" && opts.wasmModel) {
      const m = opts.wasmModel;
      const bodyObjType =
        typeof opts.wasmMod?.mjtObj?.mjOBJ_BODY === "number"
          ? opts.wasmMod.mjtObj.mjOBJ_BODY
          : (opts.wasmMod?.mjtObj?.mjOBJ_BODY?.value ?? 1);
      const jntObjType =
        typeof opts.wasmMod?.mjtObj?.mjOBJ_JOINT === "number"
          ? opts.wasmMod.mjtObj.mjOBJ_JOINT
          : (opts.wasmMod?.mjtObj?.mjOBJ_JOINT?.value ?? 3);

      this.bodyNames = [];
      for (let i = 0; i < m.nbody; i++) {
        const name =
          readCString(m.names, m.name_bodyadr?.[i]) || opts.wasmMod?.mj_id2name?.(m, bodyObjType, i) || "";
        this.bodyNames.push(name || `body_${i}`);
      }
      this.jointNames = [];
      for (let i = 0; i < m.njnt; i++) {
        if (m.jnt_type && m.jnt_type[i] === 0) {
          continue; // skip freejoint (mjJNT_FREE = 0)
        }
        const name =
          readCString(m.names, m.name_jntadr?.[i]) || opts.wasmMod?.mj_id2name?.(m, jntObjType, i) || "";
        this.jointNames.push(name || `joint_${i}`);
      }
      const rootIsFree = m.jnt_type ? m.jnt_type[0] === 0 : false;
      this.jointQposOffset = rootIsFree ? 7 : 0;
      this.jointQvelOffset = rootIsFree ? 6 : 0;
      this.nq = m.nq;
      this.nv = m.nv;
      this.nu = m.nu;
      this.na = m.na ?? 0;
      this.nsensordata = (m as { nsensordata?: number }).nsensordata ?? 0;
      this.actuatorNames = opts.parsed.actuatorNames.length > 0 ? [...opts.parsed.actuatorNames] : this.jointNames;
      this.baseMassOrig = new Float64Array(m.body_mass);
      if (m.geom_friction) this.baseFrictionOrig = new Float64Array(m.geom_friction);
      if (m.dof_damping) this.baseDampingOrig = new Float64Array(m.dof_damping);
      if (m.actuator_gear) this.baseGearOrig = new Float64Array(m.actuator_gear);
      if (opts.dt !== undefined) {
        m.opt.timestep = opts.dt;
      }
    } else {
      this.bodyNames = opts.parsed.bodies.map((b) => b.name);
      this.jointNames = opts.parsed.joints.map((j) => j.name);
      this.actuatorNames = [...opts.parsed.actuatorNames];
      const hasFree = opts.parsed.bodies.some((b) => b.hasFreeJoint);
      this.jointQposOffset = hasFree ? 7 : 0;
      this.jointQvelOffset = hasFree ? 6 : 0;
      this.nq = this.jointQposOffset + this.jointNames.length;
      this.nv = this.jointQvelOffset + this.jointNames.length;
      this.nu = this.actuatorNames.length || this.jointNames.length;
      this.na = 0;
      this.nsensordata = 0;
      const rootBody = opts.parsed.bodies[0];
      this.initBasePos = rootBody ? [...rootBody.localPos] : [0, 0, 0.3];
      this.jPos = new Float64Array(opts.parsed.joints.length);
      this.jVel = new Float64Array(opts.parsed.joints.length);
      this.reset();
    }
  }

  static async create(options: {
    mjcfXml: string;
    assets?: Record<string, string | Uint8Array> | undefined;
    spaceAnchor?: SpaceAnchorManifest | undefined;
    backend?: "auto" | "wasm" | "analytic" | undefined;
    dt?: number | undefined;
  }): Promise<MujocoWasmSession> {
    const effectiveXml = options.spaceAnchor
      ? composeAnchoredMjcf(options.mjcfXml, options.spaceAnchor)
      : options.mjcfXml;
    const parsed = parseMjcfForAnalytic(effectiveXml, options.spaceAnchor);
    const keepOutZones = options.spaceAnchor?.anchors.keepOutZones;

    const requested = options.backend ?? "auto";
    let fallbackReason: string | undefined;
    if (requested !== "analytic") {
      let wasmMod: MujocoWasmModule | null = null;
      if (registeredWasmLoader) {
        try {
          wasmMod = await registeredWasmLoader();
        } catch (err) {
          if (requested === "wasm") {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          fallbackReason = `registeredWasmLoader failed: ${msg}`;
          console.warn(`[MujocoWasmSession] ${fallbackReason}; falling back to analytic backend.`);
          wasmMod = null;
        }
      } else {
        if (!cachedMujocoPromise) {
          cachedMujocoPromise = (async () => {
            try {
              const pkgName = "mujoco-js";
              const imported = (await import(pkgName)) as {
                default?: () => Promise<MujocoWasmModule>;
              } & Partial<MujocoWasmModule>;
              if (typeof imported.default === "function") {
                return await imported.default();
              }
              if (imported.MjModel && imported.MjData) {
                return imported as MujocoWasmModule;
              }
              return null;
            } catch {
              return null;
            }
          })();
        }
        wasmMod = await cachedMujocoPromise;
        if (!wasmMod && requested === "auto") {
          fallbackReason = "MuJoCo WASM module (mujoco-js) unavailable";
        }
      }

      if (wasmMod) {
        const mountedPaths: string[] = [];
        try {
          wasmMod.FS.mkdir?.("/working");
        } catch {
          // Directory may already exist
        }
        try {
          if (wasmMod.FS.mount && wasmMod.FS.filesystems?.MEMFS) {
            wasmMod.FS.mount(wasmMod.FS.filesystems.MEMFS, {}, "/working");
          }
        } catch {
          // Mount point may already be mounted
        }
        if (options.assets) {
          for (const [rawPath, content] of Object.entries(options.assets)) {
            const safeRel = sanitizeMemfsAssetPath(rawPath);
            const full = `/working/${safeRel}`;
            const parts = safeRel.split("/");
            let acc = "/working";
            for (let i = 0; i < parts.length - 1; i++) {
              acc += `/${parts[i]}`;
              try {
                wasmMod.FS.mkdir?.(acc);
              } catch {
                // ignore existing dir
              }
            }
            wasmMod.FS.writeFile(full, content);
            mountedPaths.push(full);
          }
        }
        const modelPath = `/working/model_${nextMujocoSessionId++}.xml`;
        wasmMod.FS.writeFile(modelPath, effectiveXml);
        mountedPaths.push(modelPath);

        let model: MujocoWasmModel | undefined;
        let data: MujocoWasmData | undefined;
        try {
          if (typeof wasmMod.MjModel.mj_loadXML === "function") {
            model = wasmMod.MjModel.mj_loadXML(modelPath);
          } else if (typeof wasmMod.MjModel.loadFromXML === "function") {
            model = wasmMod.MjModel.loadFromXML(modelPath);
          } else {
            throw new Error("MuJoCo WASM module does not expose MjModel.mj_loadXML or MjModel.loadFromXML.");
          }
          data = new wasmMod.MjData(model);
          wasmMod.mj_forward(model, data);
        } catch (err) {
          data?.delete?.();
          model?.delete?.();
          for (const p of mountedPaths) {
            try {
              wasmMod.FS.unlink?.(p);
            } catch {
              // ignore cleanup failure
            }
          }
          throw err;
        }
        return new MujocoWasmSession({
          parsed,
          keepOutZones,
          dt: options.dt,
          backendUsed: "wasm",
          wasmMod,
          wasmModel: model,
          wasmData: data,
          mountedPaths,
        });
      }

      if (requested === "wasm") {
        throw new Error(
          fallbackReason ??
            "MuJoCo WASM backend was explicitly requested, but no mujoco-js module or loader is registered.",
        );
      }
    }

    return new MujocoWasmSession({
      parsed,
      keepOutZones,
      dt: options.dt,
      backendUsed: "analytic",
      ...(fallbackReason ? { fallbackReason } : {}),
    });
  }

  get hasPositionActuators(): boolean {
    return this.parsed.hasPositionActuators;
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new Error("MujocoWasmSession has already been disposed.");
    }
  }

  reset(): void {
    this.assertAlive();
    this.pendingWrenches.clear();
    if (this.backendUsed === "wasm" && this.wasmMod && this.wasmModel && this.wasmData) {
      this.wasmMod.mj_resetData(this.wasmModel, this.wasmData);
      this.wasmMod.mj_forward(this.wasmModel, this.wasmData);
      return;
    }
    this.time = 0;
    this.basePos = [...this.initBasePos];
    this.baseVel = [0, 0, 0];
    this.baseEuler = [0, 0, 0];
    this.baseAngVel = [0, 0, 0];
    this.jPos.fill(0);
    this.jVel.fill(0);
  }

  applyDomainRandomization(rand: MujocoDomainRandomization): void {
    this.assertAlive();
    this.massScale = rand.massScale ?? 1.0;
    this.frictionScale = rand.frictionScale ?? 1.0;
    this.dampingScale = rand.dampingScale ?? 1.0;
    this.gearScale = rand.actuatorGearScale ?? 1.0;

    if (rand.gravity) {
      this.gravity = [...rand.gravity];
    } else if (rand.gravityZ !== undefined) {
      this.gravity = [this.gravity[0], this.gravity[1], rand.gravityZ];
    }

    if (this.backendUsed === "wasm" && this.wasmModel) {
      const m = this.wasmModel;
      if (this.baseMassOrig) {
        for (let i = 0; i < m.body_mass.length; i++) {
          m.body_mass[i] = this.baseMassOrig[i]! * this.massScale;
        }
      }
      if (m.geom_friction && this.baseFrictionOrig) {
        for (let i = 0; i < m.geom_friction.length; i++) {
          m.geom_friction[i] = this.baseFrictionOrig[i]! * this.frictionScale;
        }
      }
      if (m.dof_damping && this.baseDampingOrig) {
        for (let i = 0; i < m.dof_damping.length; i++) {
          m.dof_damping[i] = this.baseDampingOrig[i]! * this.dampingScale;
        }
      }
      if (m.actuator_gear && this.baseGearOrig) {
        for (let i = 0; i < m.actuator_gear.length; i++) {
          m.actuator_gear[i] = this.baseGearOrig[i]! * this.gearScale;
        }
      }
      m.opt.gravity[0] = this.gravity[0];
      m.opt.gravity[1] = this.gravity[1];
      m.opt.gravity[2] = this.gravity[2];
    }
  }

  applyExternalWrench(
    bodyName: string,
    force: [number, number, number],
    torque: [number, number, number] = [0, 0, 0],
  ): void {
    this.assertAlive();
    this.pendingWrenches.set(bodyName, { force: [...force], torque: [...torque] });
    if (this.backendUsed === "wasm" && this.wasmData?.xfrc_applied) {
      const bIdx = this.bodyNames.indexOf(bodyName);
      if (bIdx >= 0) {
        const off = bIdx * 6;
        this.wasmData.xfrc_applied[off] = force[0];
        this.wasmData.xfrc_applied[off + 1] = force[1];
        this.wasmData.xfrc_applied[off + 2] = force[2];
        this.wasmData.xfrc_applied[off + 3] = torque[0];
        this.wasmData.xfrc_applied[off + 4] = torque[1];
        this.wasmData.xfrc_applied[off + 5] = torque[2];
      }
    }
  }

  clearExternalWrenches(): void {
    this.pendingWrenches.clear();
    if (this.backendUsed === "wasm" && this.wasmData?.xfrc_applied) {
      this.wasmData.xfrc_applied.fill(0);
    }
  }

  getState(): MujocoStateSnapshot {
    this.assertAlive();
    if (this.backendUsed === "wasm" && this.wasmMod && this.wasmModel && this.wasmData) {
      const rawSig = this.wasmMod.mjtState?.mjSTATE_FULLPHYSICS;
      const sig = typeof rawSig === "number" ? rawSig : (rawSig?.value ?? 2);
      const sz = this.wasmMod.mj_stateSize ? this.wasmMod.mj_stateSize(this.wasmModel, sig) : this.wasmModel.nq + this.wasmModel.nv + 1;
      let rawWasmState: number[] | undefined;
      if (typeof this.wasmMod.mj_getState === "function") {
        if (this.wasmMod.DoubleBuffer) {
          const dbuf = new this.wasmMod.DoubleBuffer(sz);
          try {
            this.wasmMod.mj_getState(this.wasmModel, this.wasmData, dbuf, sig);
            const view = dbuf.GetView();
            if (view.some((v) => v !== 0)) {
              rawWasmState = Array.from(view);
            }
          } finally {
            dbuf.delete();
          }
        } else {
          const buf = new Float64Array(sz);
          this.wasmMod.mj_getState(this.wasmModel, this.wasmData, buf, sig);
          // mujoco-js@0.0.7 Embind leaves JS Float64Array zeroed; preserve rawWasmState only when populated
          if (buf.some((v) => v !== 0)) {
            rawWasmState = Array.from(buf);
          }
        }
      }
      return {
        backend: "wasm",
        time: this.wasmData.time,
        qpos: Array.from(this.wasmData.qpos),
        qvel: Array.from(this.wasmData.qvel),
        ...(rawWasmState ? { rawWasmState } : {}),
      };
    }

    if (this.jointQposOffset === 0) {
      return {
        backend: "analytic",
        time: this.time,
        qpos: Array.from(this.jPos),
        qvel: Array.from(this.jVel),
      };
    }

    const baseQ = eulerToQuatWxyz(this.baseEuler[0], this.baseEuler[1], this.baseEuler[2]);
    return {
      backend: "analytic",
      time: this.time,
      qpos: [...this.basePos, ...baseQ, ...Array.from(this.jPos)],
      qvel: [...this.baseVel, ...this.baseAngVel, ...Array.from(this.jVel)],
    };
  }

  setState(snapshot: MujocoStateSnapshot): void {
    this.assertAlive();
    if (this.backendUsed === "wasm" && this.wasmMod && this.wasmModel && this.wasmData) {
      const rawSig = this.wasmMod.mjtState?.mjSTATE_FULLPHYSICS;
      const sig = typeof rawSig === "number" ? rawSig : (rawSig?.value ?? 2);
      if (snapshot.rawWasmState && snapshot.rawWasmState.some((v) => v !== 0)) {
        const isOfficialWasm = typeof this.wasmMod.MjModel.mj_loadXML === "function";
        if (isOfficialWasm && this.wasmMod.DoubleBuffer) {
          const dbuf = this.wasmMod.DoubleBuffer.FromArray(snapshot.rawWasmState);
          try {
            this.wasmMod.mj_setState(this.wasmModel, this.wasmData, dbuf, sig);
          } finally {
            dbuf.delete();
          }
        } else {
          this.wasmMod.mj_setState(this.wasmModel, this.wasmData, snapshot.rawWasmState as unknown as Float64Array, sig);
        }
      } else {
        this.wasmMod.mj_resetData(this.wasmModel, this.wasmData);
        this.wasmData.time = snapshot.time;
        this.wasmData.qpos.set(snapshot.qpos.slice(0, this.wasmData.qpos.length));
        this.wasmData.qvel.set(snapshot.qvel.slice(0, this.wasmData.qvel.length));
      }
      this.wasmMod.mj_forward(this.wasmModel, this.wasmData);
      return;
    }

    this.time = snapshot.time;
    if (this.jointQposOffset === 0) {
      for (let i = 0; i < this.jPos.length; i++) {
        this.jPos[i] = snapshot.qpos[i] ?? 0;
        this.jVel[i] = snapshot.qvel[i] ?? 0;
      }
      return;
    }
    this.basePos = [snapshot.qpos[0] ?? 0, snapshot.qpos[1] ?? 0, snapshot.qpos[2] ?? 0.3];
    // Reconstruct approximate roll/pitch/yaw from quaternion [w, x, y, z]
    const qw = snapshot.qpos[3] ?? 1;
    const qx = snapshot.qpos[4] ?? 0;
    const qy = snapshot.qpos[5] ?? 0;
    const qz = snapshot.qpos[6] ?? 0;
    const sinr = 2 * (qw * qx + qy * qz);
    const cosr = 1 - 2 * (qx * qx + qy * qy);
    const sinp = Math.max(-1, Math.min(1, 2 * (qw * qy - qz * qx)));
    const siny = 2 * (qw * qz + qx * qy);
    const cosy = 1 - 2 * (qy * qy + qz * qz);
    this.baseEuler = [Math.atan2(sinr, cosr), Math.asin(sinp), Math.atan2(siny, cosy)];
    this.baseVel = [snapshot.qvel[0] ?? 0, snapshot.qvel[1] ?? 0, snapshot.qvel[2] ?? 0];
    this.baseAngVel = [snapshot.qvel[3] ?? 0, snapshot.qvel[4] ?? 0, snapshot.qvel[5] ?? 0];
    for (let i = 0; i < this.jPos.length; i++) {
      this.jPos[i] = snapshot.qpos[7 + i] ?? 0;
      this.jVel[i] = snapshot.qvel[6 + i] ?? 0;
    }
  }

  private computeAnalyticBodyPoses(): MujocoBodyPose[] {
    const baseQuat = eulerToQuatWxyz(this.baseEuler[0], this.baseEuler[1], this.baseEuler[2]);
    const poses: MujocoBodyPose[] = [];
    for (let i = 0; i < this.parsed.bodies.length; i++) {
      const b = this.parsed.bodies[i]!;
      if (i === 0) {
        poses.push({
          name: b.name,
          pos: [this.basePos[0], this.basePos[1], this.basePos[2]],
          quat: baseQuat,
        });
      } else if (b.parentIndex >= 0 && b.parentIndex < poses.length) {
        const parent = poses[b.parentIndex]!;
        let q = parent.quat;
        for (const jIdx of b.jointIndices) {
          const j = this.parsed.joints[jIdx]!;
          if (j.type === "hinge") {
            q = mulQuatWxyz(q, axisAngleToQuatWxyz(j.axis, this.jPos[jIdx] ?? 0));
          }
        }
        const offset = rotateVecByQuatWxyz(parent.quat, b.localPos);
        poses.push({
          name: b.name,
          pos: [parent.pos[0] + offset[0], parent.pos[1] + offset[1], parent.pos[2] + offset[2]],
          quat: q,
        });
      } else {
        poses.push({
          name: b.name,
          pos: [...b.localPos],
          quat: this.initBaseQuat,
        });
      }
    }
    return poses;
  }

  step(ctrl?: readonly number[], nSubsteps = 1): MujocoStepOutput {
    this.assertAlive();
    const steps = Math.max(1, Math.floor(nSubsteps));

    if (this.backendUsed === "wasm" && this.wasmMod && this.wasmModel && this.wasmData) {
      const d = this.wasmData;
      if (ctrl) {
        for (let i = 0; i < Math.min(ctrl.length, d.ctrl.length); i++) {
          d.ctrl[i] = ctrl[i]!;
        }
      }
      for (let s = 0; s < steps; s++) {
        this.wasmMod.mj_step(this.wasmModel, d);
      }
      const bodyPoses: MujocoBodyPose[] = [];
      for (let i = 0; i < this.bodyNames.length; i++) {
        const pOff = i * 3;
        const qOff = i * 4;
        bodyPoses.push({
          name: this.bodyNames[i]!,
          pos: [d.xpos[pOff] ?? 0, d.xpos[pOff + 1] ?? 0, d.xpos[pOff + 2] ?? 0],
          quat: [d.xquat[qOff] ?? 1, d.xquat[qOff + 1] ?? 0, d.xquat[qOff + 2] ?? 0, d.xquat[qOff + 3] ?? 0],
        });
      }
      let peakTorque = 0;
      if (d.qfrc_actuator) {
        for (let i = 0; i < d.qfrc_actuator.length; i++) {
          peakTorque = Math.max(peakTorque, Math.abs(d.qfrc_actuator[i]!));
        }
      } else if (ctrl) {
        for (let i = 0; i < ctrl.length; i++) {
          peakTorque = Math.max(peakTorque, Math.abs(ctrl[i]!));
        }
      }
      const contacts: MujocoContactSample[] = [];
      const contactVec = d.contact;
      if (contactVec) {
        if (Array.isArray(contactVec)) {
          const count = typeof d.ncon === "number" ? Math.min(d.ncon, contactVec.length) : contactVec.length;
          for (let i = 0; i < count; i++) {
            const c = contactVec[i]!;
            const dist = c.dist ?? 0;
            const pen = Math.max(0, -dist);
            const normalForceN = pen > 0 ? Math.max(10, pen * 5000) : dist <= 1e-4 ? 10 : 0;
            contacts.push({
              time: d.time,
              geomA: `geom_${c.geom1 ?? 0}`,
              geomB: `geom_${c.geom2 ?? 1}`,
              point: [c.pos?.[0] ?? 0, c.pos?.[1] ?? 0, c.pos?.[2] ?? 0],
              normalForceN,
              penetrationM: pen,
            });
          }
        } else if (typeof contactVec.get === "function") {
          const vecSize = typeof contactVec.size === "function" ? contactVec.size() : (contactVec.length ?? 0);
          const count = typeof d.ncon === "number" ? Math.min(d.ncon, vecSize || d.ncon) : vecSize;
          for (let i = 0; i < count; i++) {
            const c = contactVec.get(i);
            const dist = c.dist ?? 0;
            const pen = Math.max(0, -dist);
            const normalForceN = pen > 0 ? Math.max(10, pen * 5000) : dist <= 1e-4 ? 10 : 0;
            contacts.push({
              time: d.time,
              geomA: `geom_${c.geom1 ?? 0}`,
              geomB: `geom_${c.geom2 ?? 1}`,
              point: [c.pos?.[0] ?? 0, c.pos?.[1] ?? 0, c.pos?.[2] ?? 0],
              normalForceN,
              penetrationM: pen,
            });
          }
        }
      }
      const ko = evaluateKeepOutClearance(d.time, bodyPoses, this.keepOutZones);
      return {
        time: d.time,
        qpos: new Float64Array(d.qpos),
        qvel: new Float64Array(d.qvel),
        bodyPoses,
        contacts,
        peakContactForceN: contacts.reduce((acc, c) => Math.max(acc, c.normalForceN), 0),
        peakTorqueNm: peakTorque,
        minKeepOutDistanceM: ko.minDistance,
        closestKeepOut: ko.closest,
      };
    }

    // Analytic articulated rigid-body + penalty contact stepper
    const subDt = this.dt;
    let lastContacts: MujocoContactSample[] = [];
    let peakContactForceN = 0;
    let peakTorqueNm = 0;
    let bodyPoses = this.computeAnalyticBodyPoses();

    const totalMass = Math.max(
      0.2,
      this.parsed.bodies.reduce((sum, b) => sum + b.mass, 0) * this.massScale,
    );
    const totalInertia: [number, number, number] = [
      Math.max(0.02, this.parsed.bodies[0]?.inertia[0] ?? 0.05) * this.massScale,
      Math.max(0.02, this.parsed.bodies[0]?.inertia[1] ?? 0.05) * this.massScale,
      Math.max(0.02, this.parsed.bodies[0]?.inertia[2] ?? 0.05) * this.massScale,
    ];

    for (let s = 0; s < steps; s++) {
      this.time += subDt;
      const fxTotal = [totalMass * this.gravity[0], totalMass * this.gravity[1], totalMass * this.gravity[2]];
      const tauTotal = [0, 0, 0];
      lastContacts = [];

      // External wrenches
      for (const [, w] of this.pendingWrenches) {
        fxTotal[0]! += w.force[0];
        fxTotal[1]! += w.force[1];
        fxTotal[2]! += w.force[2];
        tauTotal[0]! += w.torque[0];
        tauTotal[1]! += w.torque[1];
        tauTotal[2]! += w.torque[2];
      }

      // Joint actuator & restoring torques
      let netSupportFromJointsZ = 0;
      let netPostureStiffness = 0;
      for (let jIdx = 0; jIdx < this.parsed.joints.length; jIdx++) {
        const j = this.parsed.joints[jIdx]!;
        const q = this.jPos[jIdx]!;
        const qd = this.jVel[jIdx]!;
        const rawU = (ctrl?.[jIdx] ?? 0) * j.gear * this.gearScale;
        const u = j.forceRange ? Math.max(j.forceRange[0], Math.min(j.forceRange[1], rawU)) : rawU;
        const damp = j.damping * this.dampingScale;
        const tauJ = u - damp * qd;
        peakTorqueNm = Math.max(peakTorqueNm, Math.abs(tauJ));

        const body = this.parsed.bodies[j.bodyIndex];
        const bodyRotI = body
          ? Math.max(body.inertia[0], body.inertia[1], body.inertia[2]) + body.mass * 0.025
          : 0;
        const Ij = Math.max(0.005, (j.armature + bodyRotI) * this.massScale);
        let nextQd = (qd + (u / Ij) * subDt) / (1 + (damp / Ij) * subDt);
        let nextQ = q + nextQd * subDt;
        if (nextQ < j.range[0]) {
          nextQ = j.range[0];
          nextQd = Math.max(0, nextQd);
        } else if (nextQ > j.range[1]) {
          nextQ = j.range[1];
          nextQd = Math.min(0, nextQd);
        }
        this.jPos[jIdx] = nextQ;
        this.jVel[jIdx] = nextQd;

        // Articulated leg reaction: supports robot height proportional to actuator effort
        netSupportFromJointsZ += Math.abs(u) * 0.35;
        netPostureStiffness += Math.min(35, Math.abs(j.kp));
      }

      // Compute world poses and penalty contacts against floor & static boxes
      bodyPoses = this.computeAnalyticBodyPoses();
      const postureScale =
        this.parsed.joints.length > 0
          ? Math.min(1.0, (netPostureStiffness + netSupportFromJointsZ) / (this.parsed.joints.length * 10))
          : 1.0;
      const legExtensionScale = this.parsed.joints.length > 0 ? 0.35 + 0.65 * postureScale : 1.0;
      const kContact = 4500 * Math.max(0.25, this.massScale);
      const cContact = 140 * Math.sqrt(Math.max(0.25, this.massScale));

      for (let bIdx = 0; bIdx < this.parsed.bodies.length; bIdx++) {
        const body = this.parsed.bodies[bIdx]!;
        const pose = bodyPoses[bIdx]!;
        for (const g of body.geoms) {
          if (g.type === "plane") continue;
          const gOff = rotateVecByQuatWxyz(pose.quat, g.pos);
          const effOffZ = bIdx > 0 && gOff[2] < 0 ? gOff[2] * legExtensionScale : gOff[2];
          const gx = pose.pos[0] + gOff[0];
          const gy = pose.pos[1] + gOff[1];
          const gz = pose.pos[2] + effOffZ;
          const radius = g.type === "box" ? Math.max(0.01, g.size[2]) : Math.max(0.01, g.size[0]);
          const bottomZ = gz - radius;

          if (bottomZ < this.parsed.floorZ) {
            const pen = this.parsed.floorZ - bottomZ;
            // Relate foot vertical velocity to base velocity + pitch/roll lever arm
            const rx = gx - this.basePos[0];
            const ry = gy - this.basePos[1];
            const vzPoint = this.baseVel[2] + this.baseAngVel[0] * ry - this.baseAngVel[1] * rx;
            const fn = Math.max(0, kContact * pen - cContact * vzPoint);
            const effFriction = g.friction * this.frictionScale;
            const maxFric = effFriction * fn;
            const vxPoint = this.baseVel[0] - this.baseAngVel[2] * ry;
            const vyPoint = this.baseVel[1] + this.baseAngVel[2] * rx;
            const vTang = Math.hypot(vxPoint, vyPoint);
            let ffx = 0;
            let ffy = 0;
            if (vTang > 1e-6) {
              const fricMag = Math.min(maxFric, vTang * 180);
              ffx = -(vxPoint / vTang) * fricMag;
              ffy = -(vyPoint / vTang) * fricMag;
            }
            fxTotal[0]! += ffx;
            fxTotal[1]! += ffy;
            fxTotal[2]! += fn;
            // Contact restoring moment on base
            tauTotal[0]! += ry * fn - (gz - this.basePos[2]) * ffy;
            tauTotal[1]! += -rx * fn + (gz - this.basePos[2]) * ffx;
            tauTotal[2]! += rx * ffy - ry * ffx;

            peakContactForceN = Math.max(peakContactForceN, fn);
            lastContacts.push({
              time: this.time,
              geomA: g.name,
              geomB: "space_floor",
              point: [gx, gy, this.parsed.floorZ],
              normalForceN: fn,
              penetrationM: pen,
            });
          }
        }
      }

      // Quasi-static leg extension lift when robot has articulated joints near ground
      if (this.parsed.joints.length > 0 && lastContacts.length > 0) {
        const postureScale = Math.min(1.0, (netPostureStiffness + netSupportFromJointsZ) / (this.parsed.joints.length * 10));
        const nominalH = Math.max(0.18, this.initBasePos[2]);
        const errZ = nominalH * (0.55 + 0.45 * postureScale) - this.basePos[2];
        fxTotal[2]! += Math.max(0, errZ * 260 * postureScale - this.baseVel[2] * 35);
        // Passive posture attitude stabilization proportional to active joint stiffness
        tauTotal[0]! += -this.baseEuler[0] * (8 * postureScale) - this.baseAngVel[0] * 1.8;
        tauTotal[1]! += -this.baseEuler[1] * (8 * postureScale) - this.baseAngVel[1] * 1.8;
        tauTotal[2]! += -this.baseEuler[2] * (4 * postureScale) - this.baseAngVel[2] * 1.2;
      }

      // Semi-implicit Euler base integration
      if (this.parsed.bodies[0]?.hasFreeJoint !== false) {
        this.baseVel[0] += (fxTotal[0]! / totalMass) * subDt;
        this.baseVel[1] += (fxTotal[1]! / totalMass) * subDt;
        this.baseVel[2] += (fxTotal[2]! / totalMass) * subDt;
        this.basePos[0] += this.baseVel[0] * subDt;
        this.basePos[1] += this.baseVel[1] * subDt;
        this.basePos[2] = Math.max(this.parsed.floorZ + 0.02, this.basePos[2] + this.baseVel[2] * subDt);

        this.baseAngVel[0] += (tauTotal[0]! / totalInertia[0]) * subDt;
        this.baseAngVel[1] += (tauTotal[1]! / totalInertia[1]) * subDt;
        this.baseAngVel[2] += (tauTotal[2]! / totalInertia[2]) * subDt;
        this.baseEuler[0] += this.baseAngVel[0] * subDt;
        this.baseEuler[1] += this.baseAngVel[1] * subDt;
        this.baseEuler[2] += this.baseAngVel[2] * subDt;
      }
    }

    bodyPoses = this.computeAnalyticBodyPoses();
    const baseQ = eulerToQuatWxyz(this.baseEuler[0], this.baseEuler[1], this.baseEuler[2]);
    const qpos =
      this.jointQposOffset === 0
        ? new Float64Array(this.jPos)
        : new Float64Array([...this.basePos, ...baseQ, ...Array.from(this.jPos)]);
    const qvel =
      this.jointQvelOffset === 0
        ? new Float64Array(this.jVel)
        : new Float64Array([...this.baseVel, ...this.baseAngVel, ...Array.from(this.jVel)]);
    const ko = evaluateKeepOutClearance(this.time, bodyPoses, this.keepOutZones);

    return {
      time: this.time,
      qpos,
      qvel,
      bodyPoses,
      contacts: lastContacts,
      peakContactForceN,
      peakTorqueNm,
      minKeepOutDistanceM: ko.minDistance,
      closestKeepOut: ko.closest,
    };
  }

  /**
   * Executes `nSteps` open-loop steps with a flattened control sequence `ctrlSeq` (`nSteps * nu`),
   * using the C++ `rolloutTrajectory` WASM kernel when available.
   */
  rolloutOpenLoopBatch(
    ctrlSeq: ArrayLike<number>,
    nSteps: number,
  ): { qposSeq: Float64Array; qvelSeq: Float64Array; xposSeq: Float64Array } {
    this.assertAlive();
    const nq = this.nq;
    const nv = this.nv;
    const nu = this.nu;
    const nb3 = 3 * this.bodyNames.length;
    if (
      this.backendUsed === "wasm" &&
      this.wasmMod?.rolloutTrajectory &&
      this.wasmMod.DoubleBuffer &&
      this.wasmModel &&
      this.wasmData
    ) {
      const ctrlBuf = this.wasmMod.DoubleBuffer.FromArray(ctrlSeq);
      const qposBuf = new this.wasmMod.DoubleBuffer(nSteps * nq);
      const qvelBuf = new this.wasmMod.DoubleBuffer(nSteps * nv);
      const xposBuf = new this.wasmMod.DoubleBuffer(nSteps * nb3);
      try {
        this.wasmMod.rolloutTrajectory(this.wasmModel, this.wasmData, ctrlBuf, nSteps, qposBuf, qvelBuf, xposBuf);
        return {
          qposSeq: new Float64Array(qposBuf.GetView()),
          qvelSeq: new Float64Array(qvelBuf.GetView()),
          xposSeq: new Float64Array(xposBuf.GetView()),
        };
      } finally {
        ctrlBuf.delete();
        qposBuf.delete();
        qvelBuf.delete();
        xposBuf.delete();
      }
    }

    const qposSeq = new Float64Array(nSteps * nq);
    const qvelSeq = new Float64Array(nSteps * nv);
    const xposSeq = new Float64Array(nSteps * nb3);
    for (let k = 0; k < nSteps; k++) {
      const ctrlSlice = new Array<number>(nu);
      for (let j = 0; j < nu; j++) ctrlSlice[j] = ctrlSeq[k * nu + j] ?? 0;
      const out = this.step(ctrlSlice, 1);
      qposSeq.set(out.qpos.subarray(0, nq), k * nq);
      qvelSeq.set(out.qvel.subarray(0, nv), k * nv);
      for (let b = 0; b < out.bodyPoses.length; b++) {
        const p = out.bodyPoses[b]!.pos;
        xposSeq[k * nb3 + b * 3 + 0] = p[0];
        xposSeq[k * nb3 + b * 3 + 1] = p[1];
        xposSeq[k * nb3 + b * 3 + 2] = p[2];
      }
    }
    return { qposSeq, qvelSeq, xposSeq };
  }

  /**
   * Returns true when the generic native C++ `rolloutMlpPolicy` WASM binding is loaded and usable.
   */
  hasMlpPolicyRollout(): boolean {
    return Boolean(
      this.backendUsed === "wasm" &&
        this.wasmMod?.rolloutMlpPolicy &&
        this.wasmMod.DoubleBuffer &&
        this.wasmModel &&
        this.wasmData &&
        this.hasPositionActuators,
    );
  }

  /**
   * Runs `nSteps` closed-loop control ticks (`substeps` physics substeps each) completely inside
   * the generic `rolloutMlpPolicy` WASM kernel without per-step JS<->WASM boundary crossings.
   */
  rolloutMlpPolicyFast(params: {
    weights: ArrayLike<number>;
    biases: ArrayLike<number>;
    layerDims: ArrayLike<number>;
    layerActivations?: ArrayLike<number> | undefined;
    obsFlags?: number | undefined;
    extraObs?: ArrayLike<number> | undefined;
    obsMean?: ArrayLike<number> | undefined;
    obsInvStd?: ArrayLike<number> | undefined;
    actionScale?: ArrayLike<number> | undefined;
    actionOffset?: ArrayLike<number> | undefined;
    ctrlMin?: ArrayLike<number> | undefined;
    ctrlMax?: ArrayLike<number> | undefined;
    delaySteps?: number | undefined;
    nSteps: number;
    substeps?: number | undefined;
  }): { qposSeq: Float64Array; qvelSeq: Float64Array; ctrlSeq: Float64Array } {
    this.assertAlive();
    if (!this.wasmMod?.rolloutMlpPolicy || !this.wasmMod.DoubleBuffer || !this.wasmModel || !this.wasmData) {
      throw new Error("Native rolloutMlpPolicy WASM binding is unavailable on this session.");
    }
    const nSteps = Math.max(1, params.nSteps);
    const substeps = Math.max(1, params.substeps ?? 1);
    const delaySteps = Math.max(0, params.delaySteps ?? 0);
    const obsFlags = params.obsFlags ?? 1 | 2;
    const nq = this.nq;
    const nv = this.nv;
    const nu = this.nu;

    const wBuf = this.wasmMod.DoubleBuffer.FromArray(params.weights);
    const bBuf = this.wasmMod.DoubleBuffer.FromArray(params.biases);
    const dBuf = this.wasmMod.DoubleBuffer.FromArray(params.layerDims);
    const actBuf = params.layerActivations ? this.wasmMod.DoubleBuffer.FromArray(params.layerActivations) : null;
    const extraBuf = params.extraObs ? this.wasmMod.DoubleBuffer.FromArray(params.extraObs) : null;
    const meanBuf = params.obsMean ? this.wasmMod.DoubleBuffer.FromArray(params.obsMean) : null;
    const invStdBuf = params.obsInvStd ? this.wasmMod.DoubleBuffer.FromArray(params.obsInvStd) : null;
    const scaleBuf = params.actionScale ? this.wasmMod.DoubleBuffer.FromArray(params.actionScale) : null;
    const offsetBuf = params.actionOffset ? this.wasmMod.DoubleBuffer.FromArray(params.actionOffset) : null;
    const minBuf = params.ctrlMin ? this.wasmMod.DoubleBuffer.FromArray(params.ctrlMin) : null;
    const maxBuf = params.ctrlMax ? this.wasmMod.DoubleBuffer.FromArray(params.ctrlMax) : null;
    const outQpos = new this.wasmMod.DoubleBuffer(nSteps * nq);
    const outQvel = new this.wasmMod.DoubleBuffer(nSteps * nv);
    const outCtrl = new this.wasmMod.DoubleBuffer(nSteps * nu);
    try {
      this.wasmMod.rolloutMlpPolicy(
        this.wasmModel,
        this.wasmData,
        wBuf,
        bBuf,
        dBuf,
        actBuf,
        obsFlags,
        extraBuf,
        meanBuf,
        invStdBuf,
        scaleBuf,
        offsetBuf,
        minBuf,
        maxBuf,
        delaySteps,
        nSteps,
        substeps,
        outQpos,
        outQvel,
        outCtrl,
        null,
      );
      return {
        qposSeq: new Float64Array(outQpos.GetView()),
        qvelSeq: new Float64Array(outQvel.GetView()),
        ctrlSeq: new Float64Array(outCtrl.GetView()),
      };
    } finally {
      wBuf.delete();
      bBuf.delete();
      dBuf.delete();
      actBuf?.delete();
      extraBuf?.delete();
      meanBuf?.delete();
      invStdBuf?.delete();
      scaleBuf?.delete();
      offsetBuf?.delete();
      minBuf?.delete();
      maxBuf?.delete();
      outQpos.delete();
      outQvel.delete();
      outCtrl.delete();
    }
  }

  /**
   * Linearizes discrete-time dynamics `x_{k+1} = A_k x_k + B_k u_k` along a trajectory
   * using MuJoCo's `linearizeTrajectoryFD` / `mjd_transitionFD` when on WASM, or finite differences otherwise.
   */
  linearizeTrajectory(params: {
    qposSeq: number[][];
    qvelSeq: number[][];
    ctrlSeq: number[][];
    eps?: number | undefined;
    centered?: boolean | undefined;
  }): { A: number[][][]; B: number[][][]; stateDim: number; ctrlDim: number } {
    this.assertAlive();
    const nSteps = Math.min(params.qposSeq.length, params.qvelSeq.length, params.ctrlSeq.length);
    const nx = 2 * this.nv + this.na;
    const nu = this.nu;
    const eps = params.eps ?? 1e-6;
    const centered = params.centered ?? false;

    if (nSteps === 0) {
      return { A: [], B: [], stateDim: nx, ctrlDim: nu };
    }

    const reshapeFlatMat = (flat: Float64Array, offset: number, rows: number, cols: number): number[][] => {
      const mat: number[][] = [];
      for (let r = 0; r < rows; r++) {
        const row: number[] = [];
        for (let c = 0; c < cols; c++) {
          row.push(flat[offset + r * cols + c] ?? 0);
        }
        mat.push(row);
      }
      return mat;
    };

    if (this.backendUsed === "wasm" && this.wasmMod && this.wasmModel && this.wasmData && this.wasmMod.DoubleBuffer) {
      const nq = this.nq;
      const nv = this.nv;
      if (this.wasmMod.linearizeTrajectoryFD) {
        const flatQpos = new Float64Array(nSteps * nq);
        const flatQvel = new Float64Array(nSteps * nv);
        const flatCtrl = new Float64Array(nSteps * nu);
        for (let k = 0; k < nSteps; k++) {
          for (let i = 0; i < nq; i++) flatQpos[k * nq + i] = params.qposSeq[k]![i] ?? 0;
          for (let i = 0; i < nv; i++) flatQvel[k * nv + i] = params.qvelSeq[k]![i] ?? 0;
          for (let i = 0; i < nu; i++) flatCtrl[k * nu + i] = params.ctrlSeq[k]![i] ?? 0;
        }
        const qposBuf = this.wasmMod.DoubleBuffer.FromArray(flatQpos);
        const qvelBuf = this.wasmMod.DoubleBuffer.FromArray(flatQvel);
        const ctrlBuf = this.wasmMod.DoubleBuffer.FromArray(flatCtrl);
        const outA = new this.wasmMod.DoubleBuffer(nSteps * nx * nx);
        const outB = new this.wasmMod.DoubleBuffer(nSteps * nx * nu);
        try {
          this.wasmMod.linearizeTrajectoryFD(
            this.wasmModel,
            this.wasmData,
            qposBuf,
            qvelBuf,
            ctrlBuf,
            nSteps,
            eps,
            centered,
            outA,
            outB,
          );
          const aView = outA.GetView();
          const bView = outB.GetView();
          const A: number[][][] = [];
          const B: number[][][] = [];
          for (let k = 0; k < nSteps; k++) {
            A.push(reshapeFlatMat(aView, k * nx * nx, nx, nx));
            B.push(reshapeFlatMat(bView, k * nx * nu, nx, nu));
          }
          return { A, B, stateDim: nx, ctrlDim: nu };
        } finally {
          qposBuf.delete();
          qvelBuf.delete();
          ctrlBuf.delete();
          outA.delete();
          outB.delete();
        }
      }

      if (this.wasmMod.mjd_transitionFD) {
        const aBuf = new this.wasmMod.DoubleBuffer(nx * nx);
        const bBuf = new this.wasmMod.DoubleBuffer(nx * nu);
        try {
          const A: number[][][] = [];
          const B: number[][][] = [];
          for (let k = 0; k < nSteps; k++) {
            this.wasmData.qpos.set(params.qposSeq[k]!.slice(0, nq));
            this.wasmData.qvel.set(params.qvelSeq[k]!.slice(0, nv));
            this.wasmData.ctrl.set(params.ctrlSeq[k]!.slice(0, nu));
            this.wasmMod.mj_forward(this.wasmModel, this.wasmData);
            this.wasmMod.mjd_transitionFD(this.wasmModel, this.wasmData, eps, centered, aBuf, bBuf, null, null);
            A.push(reshapeFlatMat(aBuf.GetView(), 0, nx, nx));
            B.push(reshapeFlatMat(bBuf.GetView(), 0, nx, nu));
          }
          return { A, B, stateDim: nx, ctrlDim: nu };
        } finally {
          aBuf.delete();
          bBuf.delete();
        }
      }
    }

    // Analytic finite-difference fallback along trajectory
    const A: number[][][] = [];
    const B: number[][][] = [];
    const saved = this.getState();
    try {
      for (let k = 0; k < nSteps; k++) {
        const qp = params.qposSeq[k]!;
        const qv = params.qvelSeq[k]!;
        const u0 = params.ctrlSeq[k]!;
        const Ak = Array.from({ length: nx }, () => new Array<number>(nx).fill(0));
        const Bk = Array.from({ length: nx }, () => new Array<number>(nu).fill(0));

        this.setState({ backend: this.backendUsed, time: k * this.dt, qpos: [...qp], qvel: [...qv] });
        const nom = this.step(u0, 1);
        const nomState = [
          ...nom.qpos.slice(this.jointQposOffset, this.jointQposOffset + this.jointNames.length),
          ...nom.qvel.slice(this.jointQvelOffset, this.jointQvelOffset + this.jointNames.length),
        ];

        for (let j = 0; j < Math.min(nx, nomState.length); j++) {
          const qpP = [...qp];
          const qvP = [...qv];
          if (j < this.jointNames.length) {
            qpP[this.jointQposOffset + j] = (qpP[this.jointQposOffset + j] ?? 0) + eps;
          } else {
            const vIdx = j - this.jointNames.length;
            qvP[this.jointQvelOffset + vIdx] = (qvP[this.jointQvelOffset + vIdx] ?? 0) + eps;
          }
          this.setState({ backend: this.backendUsed, time: k * this.dt, qpos: qpP, qvel: qvP });
          const pOut = this.step(u0, 1);
          const pState = [
            ...pOut.qpos.slice(this.jointQposOffset, this.jointQposOffset + this.jointNames.length),
            ...pOut.qvel.slice(this.jointQvelOffset, this.jointQvelOffset + this.jointNames.length),
          ];
          for (let i = 0; i < Math.min(nx, pState.length); i++) {
            Ak[i]![j] = ((pState[i] ?? 0) - (nomState[i] ?? 0)) / eps;
          }
        }

        for (let j = 0; j < nu; j++) {
          const uP = [...u0];
          uP[j] = (uP[j] ?? 0) + eps;
          this.setState({ backend: this.backendUsed, time: k * this.dt, qpos: [...qp], qvel: [...qv] });
          const pOut = this.step(uP, 1);
          const pState = [
            ...pOut.qpos.slice(this.jointQposOffset, this.jointQposOffset + this.jointNames.length),
            ...pOut.qvel.slice(this.jointQvelOffset, this.jointQvelOffset + this.jointNames.length),
          ];
          for (let i = 0; i < Math.min(nx, pState.length); i++) {
            Bk[i]![j] = ((pState[i] ?? 0) - (nomState[i] ?? 0)) / eps;
          }
        }

        A.push(Ak);
        B.push(Bk);
      }
    } finally {
      this.setState(saved);
    }
    return { A, B, stateDim: nx, ctrlDim: nu };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.wasmData?.delete?.();
    this.wasmModel?.delete?.();
    if (this.wasmMod?.FS.unlink) {
      for (const p of this.mountedPaths) {
        try {
          this.wasmMod.FS.unlink(p);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }
}

// ── High-Level Rollout Runner ──

export async function runMujocoRollout(config: MujocoRolloutConfig): Promise<MujocoRolloutResult> {
  const dt = config.dt ?? 0.005;
  const substeps = Math.max(1, config.substeps ?? 1);
  const stepDt = dt * substeps;
  const durationSec = Math.max(stepDt, config.durationSec ?? 2.0);
  const numSteps = Math.max(1, Math.round(durationSec / stepDt));

  const session = await MujocoWasmSession.create({
    mjcfXml: config.mjcfXml,
    assets: config.assets,
    spaceAnchor: config.spaceAnchor,
    backend: config.backend,
    dt,
  });

  try {
    if (config.randomization) {
      session.applyDomainRandomization(config.randomization);
    }

    const jointNames = session.jointNames;
    const states: string[] = [
      "base.x",
      "base.y",
      "base.z",
      "base.vx",
      "base.vy",
      "base.vz",
      "contact.peak_force",
      "keepout.min_clearance",
      ...jointNames.map((j) => `${j}.q`),
      ...jointNames.map((j) => `${j}.qd`),
      ...jointNames.map((j) => `${j}.tau`),
    ];

    const t: number[] = [];
    const y: number[][] = [];
    const bodyPosesHistory: MujocoBodyPose[][] = [];
    const contacts: MujocoContactSample[] = [];
    const clearanceHistory: MujocoClearanceSample[] = [];

    let minKeepOutDistanceM = Number.POSITIVE_INFINITY;
    let peakContactForceN = 0;
    let peakTorqueNm = 0;
    let totalEnergyJ = 0;
    let lastStepOut: MujocoStepOutput | null = null;

    let sampledPolicy: SampledPolicyController | null = null;
    let policyInputDim = 0;
    if (config.onnxPolicy && typeof config.controller !== "function") {
      const polSpec = config.onnxPolicy;
      const rom = polSpec.rom ?? (polSpec.onnxBytes ? importONNXToROM(polSpec.onnxBytes) : undefined);
      if (!rom) {
        throw new Error("MujocoOnnxPolicySpec requires either 'rom' or 'onnxBytes'.");
      }
      policyInputDim = rom.inputNames.length;
      sampledPolicy = new SampledPolicyController(rom, {
        name: polSpec.name ?? "mujoco_onnx_policy",
        samplePeriod: polSpec.samplePeriod ?? 0.02,
        commandDelay: polSpec.commandDelay ?? 0.0,
        actionScale: polSpec.actionScale ?? 0.5,
        actionOffset: polSpec.actionOffset ?? 0.0,
        actionDim: Math.max(jointNames.length, rom.outputNames.length),
      });
    }

    for (let stepIdx = 0; stepIdx < numSteps; stepIdx++) {
      const currentTime = stepIdx * stepDt;
      const snapBefore = session.getState();

      // Apply randomization push or explicit external wrenches active at currentTime
      session.clearExternalWrenches();
      const rand = config.randomization;
      if (rand?.pushForce && rand.pushBody) {
        const start = rand.pushStartSec ?? 0.25;
        const dur = rand.pushDurationSec ?? 0.2;
        if (currentTime >= start && currentTime <= start + dur) {
          session.applyExternalWrench(rand.pushBody, rand.pushForce);
        }
      }
      if (config.externalWrenches) {
        for (const w of config.externalWrenches) {
          if (currentTime >= w.startSec && currentTime <= w.endSec) {
            session.applyExternalWrench(w.bodyName, w.force, w.torque);
          }
        }
      }

      let ctrl: number[] = new Array<number>(jointNames.length).fill(0);
      if (typeof config.controller === "function") {
        ctrl = config.controller({
          time: currentTime,
          qpos: snapBefore.qpos,
          qvel: snapBefore.qvel,
          jointNames,
          bodyPoses: lastStepOut?.bodyPoses ?? [],
          backendUsed: session.backendUsed,
          hasPositionActuators: session.hasPositionActuators,
        });
      } else if (sampledPolicy && config.onnxPolicy) {
        const polSpec = config.onnxPolicy;
        const rawObs = polSpec.buildObs
          ? polSpec.buildObs({
              time: currentTime,
              qpos: snapBefore.qpos,
              qvel: snapBefore.qvel,
              jointNames,
              bodyPoses: lastStepOut?.bodyPoses ?? [],
            })
          : [
              ...snapBefore.qpos.slice(0, 3),
              ...snapBefore.qvel.slice(0, 3),
              ...snapBefore.qpos.slice(7),
              ...snapBefore.qvel.slice(6),
            ];
        const obsVec =
          policyInputDim > 0
            ? Array.from({ length: policyInputDim }, (_, idx) => rawObs[idx] ?? 0)
            : rawObs;
        const qTargets = sampledPolicy.step(currentTime, obsVec);
        const kp = polSpec.kp ?? 28;
        const kd = polSpec.kd ?? 2.5;
        const limit = polSpec.torqueLimitNm ?? 40;
        ctrl = jointNames.map((_, idx) => {
          const target = qTargets[idx] ?? 0;
          if (session.backendUsed === "wasm" && session.hasPositionActuators) {
            return target;
          }
          const q = snapBefore.qpos[session.jointQposOffset + idx] ?? 0;
          const qd = snapBefore.qvel[session.jointQvelOffset + idx] ?? 0;
          const raw = kp * (target - q) - kd * qd;
          return Math.max(-limit, Math.min(limit, raw));
        });
      } else if (config.controller) {
        const pd = config.controller;
        const limit = pd.torqueLimitNm ?? 100;
        ctrl = jointNames.map((jName, idx) => {
          const target = Array.isArray(pd.targetPositions)
            ? (pd.targetPositions[idx] ?? 0)
            : (pd.targetPositions?.[jName] ?? 0);
          if (session.backendUsed === "wasm" && session.hasPositionActuators) {
            return target;
          }
          const q = snapBefore.qpos[session.jointQposOffset + idx] ?? 0;
          const qd = snapBefore.qvel[session.jointQvelOffset + idx] ?? 0;
          const raw = pd.kp * (target - q) - pd.kd * qd;
          return Math.max(-limit, Math.min(limit, raw));
        });
      }

      const out = session.step(ctrl, substeps);
      lastStepOut = out;
      t.push(out.time);
      bodyPosesHistory.push(out.bodyPoses);

      if (out.contacts.length > 0 && contacts.length < 512) {
        contacts.push(out.contacts[0]!);
      }
      if (out.closestKeepOut) {
        clearanceHistory.push(out.closestKeepOut);
      }

      peakContactForceN = Math.max(peakContactForceN, out.peakContactForceN);
      peakTorqueNm = Math.max(peakTorqueNm, out.peakTorqueNm);
      if (Number.isFinite(out.minKeepOutDistanceM)) {
        minKeepOutDistanceM = Math.min(minKeepOutDistanceM, out.minKeepOutDistanceM);
      }

      for (let j = 0; j < jointNames.length; j++) {
        const tau = ctrl[j] ?? 0;
        const qd = out.qvel[session.jointQvelOffset + j] ?? 0;
        totalEnergyJ += Math.abs(tau * qd) * stepDt;
      }

      const basePosOut =
        session.jointQposOffset >= 7
          ? [out.qpos[0] ?? 0, out.qpos[1] ?? 0, out.qpos[2] ?? 0]
          : (out.bodyPoses[0]?.pos ?? [0, 0, 0]);
      const baseVelOut =
        session.jointQvelOffset >= 6 ? [out.qvel[0] ?? 0, out.qvel[1] ?? 0, out.qvel[2] ?? 0] : [0, 0, 0];
      const row: number[] = [
        basePosOut[0] ?? 0,
        basePosOut[1] ?? 0,
        basePosOut[2] ?? 0,
        baseVelOut[0] ?? 0,
        baseVelOut[1] ?? 0,
        baseVelOut[2] ?? 0,
        out.peakContactForceN,
        Number.isFinite(out.minKeepOutDistanceM) ? out.minKeepOutDistanceM : 999,
      ];
      for (let j = 0; j < jointNames.length; j++) row.push(out.qpos[session.jointQposOffset + j] ?? 0);
      for (let j = 0; j < jointNames.length; j++) row.push(out.qvel[session.jointQvelOffset + j] ?? 0);
      for (let j = 0; j < jointNames.length; j++) row.push(ctrl[j] ?? 0);
      y.push(row);
    }

    const finalStateSnapshot = session.getState();
    const finalBasePos: [number, number, number] =
      session.jointQposOffset >= 7
        ? [
            finalStateSnapshot.qpos[0] ?? 0,
            finalStateSnapshot.qpos[1] ?? 0,
            finalStateSnapshot.qpos[2] ?? 0,
          ]
        : (lastStepOut?.bodyPoses[0]?.pos ?? [0, 0, 0]);

    return {
      t,
      y,
      states,
      backendUsed: session.backendUsed,
      ...(session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}),
      bodyNames: session.bodyNames,
      jointNames,
      bodyPoses: bodyPosesHistory,
      contacts,
      clearanceHistory,
      minKeepOutDistanceM: Number.isFinite(minKeepOutDistanceM) ? minKeepOutDistanceM : 999,
      peakContactForceN,
      peakTorqueNm,
      totalEnergyJ,
      finalBasePos,
      finalStateSnapshot,
    };
  } finally {
    session.dispose();
  }
}

export interface MujocoLinearizationResult {
  A: number[][][];
  B: number[][][];
  stateDim: number;
  ctrlDim: number;
  backendUsed: "wasm" | "analytic";
}

export async function linearizeMujocoTrajectory(config: {
  mjcfXml: string;
  assets?: Record<string, string | Uint8Array> | undefined;
  spaceAnchor?: SpaceAnchorManifest | undefined;
  backend?: "auto" | "wasm" | "analytic" | undefined;
  dt?: number | undefined;
  qposSeq: number[][];
  qvelSeq: number[][];
  ctrlSeq: number[][];
  eps?: number | undefined;
  centered?: boolean | undefined;
}): Promise<MujocoLinearizationResult> {
  const session = await MujocoWasmSession.create({
    mjcfXml: config.mjcfXml,
    assets: config.assets,
    spaceAnchor: config.spaceAnchor,
    backend: config.backend,
    dt: config.dt,
  });
  try {
    const lin = session.linearizeTrajectory({
      qposSeq: config.qposSeq,
      qvelSeq: config.qvelSeq,
      ctrlSeq: config.ctrlSeq,
      eps: config.eps,
      centered: config.centered,
    });
    return {
      ...lin,
      backendUsed: session.backendUsed,
    };
  } finally {
    session.dispose();
  }
}
