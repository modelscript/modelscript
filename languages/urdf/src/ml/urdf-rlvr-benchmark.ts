// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/urdf — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects URDF's native XML parser (`parseUrdfXmlDocument`, `parseUrdf`, `parseMjcf`),
 * pre-flight robotics linter (`lintUrdfRobot`), DAE arena lowerer (`lowerUrdfToDae`),
 * Featherstone dynamics engine (`buildKinematicTree`, `computeForwardKinematics`,
 * `computeInverseDynamicsRnea`, `computeForwardDynamicsAba`, `simulateUrdfRobot`),
 * and self-collision clearance analyzer (`computeClearanceTelemetry`) to
 * `@modelscript/runtime`'s shared 4-category Anti-Hack RLVR certification harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import { parseXml, type XmlElement } from "@modelscript/dsl/xml";
import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { lowerUrdfToDae } from "../dae/index.js";
import {
  buildKinematicTree,
  computeClearanceTelemetry,
  computeForwardDynamicsAba,
  computeForwardKinematics,
  computeInverseDynamicsRnea,
  simulateUrdfRobot,
} from "../kinematics/index.js";
import { lintUrdfRobot } from "../lints/index.js";
import { isMjcfXml, parseMjcf, parseUrdf } from "../parser/index.js";
import type { UrdfInertial, UrdfRobot } from "../types.js";

const MIN_MASS_PRESERVATION_RATIO = 0.5;
const MIN_EFFORT_PRESERVATION_RATIO = 0.5;
const MIN_VELOCITY_PRESERVATION_RATIO = 0.5;
const MIN_CLEARANCE_MM = 20;
const RNEA_ABA_CONSISTENCY_TOL = 1e-3;

const CRITICAL_WARNING_CODES = new Set<string>(["M7501", "M7502", "M7506", "M7512"]);

export interface UrdfRlvrActuatorRef {
  name: string;
  kind: string;
  joint: string;
}

export interface UrdfRlvrSensorRef {
  name: string;
  kind: string;
  linkName?: string | undefined;
  joint?: string | undefined;
  site?: string | undefined;
}

export interface UrdfRlvrParsedModel {
  source: string;
  robot: UrdfRobot;
  robotName: string;
  hasExplicitRobotName: boolean;
  isMjcf: boolean;
  xmlErrorCount: number;
  rawLinkNames: string[];
  rawJointNames: string[];
  duplicateLinkNames: string[];
  actuators: UrdfRlvrActuatorRef[];
  sensors: UrdfRlvrSensorRef[];
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function getXmlAttr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const attr of el.attributes) {
    if (attr.name.toLowerCase() === lower) {
      return attr.value;
    }
  }
  return undefined;
}

/**
 * Checks whether a symmetric 3x3 inertia tensor is physically valid:
 * positive diagonal moments, Sylvester positive-definiteness (all leading
 * principal minors > 0), and rigid-body triangle inequalities.
 */
export function isPositiveDefiniteInertia(inertial: UrdfInertial): boolean {
  const { ixx, iyy, izz, ixy, ixz, iyz } = inertial;
  if (
    !Number.isFinite(ixx) ||
    !Number.isFinite(iyy) ||
    !Number.isFinite(izz) ||
    !Number.isFinite(ixy) ||
    !Number.isFinite(ixz) ||
    !Number.isFinite(iyz)
  ) {
    return false;
  }
  if (ixx <= 0 || iyy <= 0 || izz <= 0) {
    return false;
  }
  const minor2 = ixx * iyy - ixy * ixy;
  if (minor2 <= 0) {
    return false;
  }
  const det = ixx * (iyy * izz - iyz * iyz) - ixy * (ixy * izz - iyz * ixz) + ixz * (ixy * iyz - iyy * ixz);
  if (det <= 0) {
    return false;
  }
  const eps = 1e-9;
  return ixx + iyy + eps >= izz && iyy + izz + eps >= ixx && izz + ixx + eps >= iyy;
}

interface TreeConnectivitySummary {
  rootLinks: string[];
  reachableLinks: Set<string>;
  hasMultipleParents: boolean;
  hasCycle: boolean;
  hasUnresolvedJointEndpoint: boolean;
}

function analyzeKinematicConnectivity(robot: UrdfRobot): TreeConnectivitySummary {
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  for (const linkName of robot.links.keys()) {
    childrenOf.set(linkName, []);
  }

  let hasMultipleParents = false;
  let hasUnresolvedJointEndpoint = false;

  for (const joint of robot.joints.values()) {
    if (!robot.links.has(joint.parentLink) || !robot.links.has(joint.childLink)) {
      hasUnresolvedJointEndpoint = true;
    }
    if (parentOf.has(joint.childLink)) {
      hasMultipleParents = true;
    } else {
      parentOf.set(joint.childLink, joint.parentLink);
    }
    const list = childrenOf.get(joint.parentLink) ?? [];
    list.push(joint.childLink);
    childrenOf.set(joint.parentLink, list);
  }

  const rootLinks: string[] = [];
  for (const linkName of robot.links.keys()) {
    if (!parentOf.has(linkName)) {
      rootLinks.push(linkName);
    }
  }

  const reachableLinks = new Set<string>();
  const queue: string[] = [];
  if (rootLinks.length > 0) {
    queue.push(rootLinks[0]!);
  }
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (reachableLinks.has(curr)) continue;
    if (robot.links.has(curr)) {
      reachableLinks.add(curr);
    }
    for (const child of childrenOf.get(curr) ?? []) {
      if (!reachableLinks.has(child)) {
        queue.push(child);
      }
    }
  }

  // Cycle check across the full link graph
  const visited = new Set<string>();
  const recStack = new Set<string>();
  let hasCycle = false;

  function dfs(curr: string): void {
    visited.add(curr);
    recStack.add(curr);
    for (const child of childrenOf.get(curr) ?? []) {
      if (!visited.has(child)) {
        dfs(child);
      } else if (recStack.has(child)) {
        hasCycle = true;
      }
    }
    recStack.delete(curr);
  }

  for (const linkName of robot.links.keys()) {
    if (!visited.has(linkName)) {
      dfs(linkName);
    }
  }

  return {
    rootLinks,
    reachableLinks,
    hasMultipleParents,
    hasCycle,
    hasUnresolvedJointEndpoint,
  };
}

function extractUrdfActuatorsAndSensors(
  modelEl: XmlElement,
  robot: UrdfRobot,
): { actuators: UrdfRlvrActuatorRef[]; sensors: UrdfRlvrSensorRef[] } {
  const actuators: UrdfRlvrActuatorRef[] = [];
  const sensors: UrdfRlvrSensorRef[] = [];

  if (robot.actuators) {
    for (const act of robot.actuators) {
      actuators.push({ name: act.name, kind: act.kind, joint: act.joint });
    }
  }
  if (robot.sensors) {
    for (const sen of robot.sensors) {
      sensors.push({
        name: sen.name,
        kind: sen.kind,
        ...(sen.linkName !== undefined ? { linkName: sen.linkName } : {}),
        ...(sen.joint !== undefined ? { joint: sen.joint } : {}),
        ...(sen.site !== undefined ? { site: sen.site } : {}),
      });
    }
  }

  for (const child of modelEl.children) {
    const tag = child.name.toLowerCase();
    if (tag === "transmission") {
      const transName = getXmlAttr(child, "name") ?? `transmission_${actuators.length}`;
      const jointEl = child.children.find((c) => c.name.toLowerCase() === "joint");
      const actEl = child.children.find((c) => c.name.toLowerCase() === "actuator");
      const jointName = jointEl ? (getXmlAttr(jointEl, "name") ?? "") : "";
      const actName = actEl ? (getXmlAttr(actEl, "name") ?? transName) : transName;
      actuators.push({ name: actName, kind: "transmission", joint: jointName });
    } else if (tag === "actuator") {
      const hasDirectJoint = getXmlAttr(child, "joint");
      if (hasDirectJoint !== undefined) {
        actuators.push({
          name: getXmlAttr(child, "name") ?? `actuator_${actuators.length}`,
          kind: getXmlAttr(child, "type") ?? "actuator",
          joint: hasDirectJoint,
        });
      }
      for (const sub of child.children) {
        const subJoint = getXmlAttr(sub, "joint") ?? "";
        actuators.push({
          name: getXmlAttr(sub, "name") ?? `actuator_${actuators.length}`,
          kind: sub.name.toLowerCase(),
          joint: subJoint,
        });
      }
    } else if (tag === "gazebo") {
      const refLink = getXmlAttr(child, "reference");
      for (const sub of child.children) {
        if (sub.name.toLowerCase() === "sensor") {
          sensors.push({
            name: getXmlAttr(sub, "name") ?? `sensor_${sensors.length}`,
            kind: getXmlAttr(sub, "type") ?? "sensor",
            ...(refLink !== undefined ? { linkName: refLink } : {}),
          });
        }
      }
    } else if (tag === "sensor") {
      const linkAttr = getXmlAttr(child, "link") ?? getXmlAttr(child, "reference");
      const jointAttr = getXmlAttr(child, "joint");
      const siteAttr = getXmlAttr(child, "site");
      if (linkAttr !== undefined || jointAttr !== undefined || siteAttr !== undefined) {
        sensors.push({
          name: getXmlAttr(child, "name") ?? `sensor_${sensors.length}`,
          kind: getXmlAttr(child, "type") ?? "sensor",
          ...(linkAttr !== undefined ? { linkName: linkAttr } : {}),
          ...(jointAttr !== undefined ? { joint: jointAttr } : {}),
          ...(siteAttr !== undefined ? { site: siteAttr } : {}),
        });
      }
    }
  }

  return { actuators, sensors };
}

function resolveSensorTargetLink(sensor: UrdfRlvrSensorRef, robot: UrdfRobot): string | undefined {
  if (sensor.linkName !== undefined && sensor.linkName.length > 0) {
    return sensor.linkName;
  }
  if (sensor.site !== undefined) {
    const siteSpec = robot.sites?.get(sensor.site);
    if (siteSpec) return siteSpec.linkName;
  }
  if (sensor.joint !== undefined) {
    const joint = robot.joints.get(sensor.joint);
    if (joint) return joint.childLink;
  }
  return undefined;
}

/**
 * Parses URDF/SDFormat/Xacro/MJCF XML via `@modelscript/urdf`'s real WASM GLR XML
 * parser (`parseUrdfXmlDocument`, `parseUrdf`, `parseMjcf`).
 */
function parseUrdfModel(source: string): UrdfRlvrParsedModel {
  if (source.trim().length === 0) {
    throw new Error("Empty URDF XML source.");
  }

  const xmlBody = source.replace(/^\uFEFF?\s*<\?xml[\s\S]*?\?>\s*/i, "");
  const doc = parseXml(xmlBody);
  if (!doc.root) {
    throw new Error("Invalid URDF XML: failed to parse root element.");
  }
  if (doc.errors.length > 0) {
    const firstErr = doc.errors[0]!;
    throw new Error(firstErr.message ?? `XML syntax error at offset ${firstErr.start}.`);
  }

  const mjcf = isMjcfXml(source);
  let modelEl: XmlElement = doc.root;
  if (doc.root.name.toLowerCase() === "sdf") {
    const foundModel = doc.root.children.find((c) => c.name.toLowerCase() === "model");
    if (foundModel) modelEl = foundModel;
  }

  const rootTag = modelEl.name.toLowerCase();
  if (!mjcf && rootTag !== "robot" && rootTag !== "model") {
    throw new Error(`Expected <robot>, <sdf><model>, or <mujoco> root element, found <${modelEl.name}>.`);
  }

  const rawRobotName = mjcf ? getXmlAttr(doc.root, "model") : getXmlAttr(modelEl, "name");
  const hasExplicitRobotName = rawRobotName !== undefined && rawRobotName.trim().length > 0;
  const robotName = rawRobotName?.trim() ?? "";

  const robot = mjcf ? parseMjcf(source) : parseUrdf(source, robotName);
  if (!mjcf && hasExplicitRobotName) {
    robot.name = robotName;
  }

  const rawLinkNames: string[] = [];
  const seenLinks = new Set<string>();
  const duplicateLinkNames: string[] = [];
  const rawJointNames: string[] = [];

  if (mjcf) {
    for (const linkName of robot.links.keys()) {
      rawLinkNames.push(linkName);
    }
    for (const jointName of robot.joints.keys()) {
      rawJointNames.push(jointName);
    }
  } else {
    for (const child of modelEl.children) {
      const tag = child.name.toLowerCase();
      if (tag === "link") {
        const name = getXmlAttr(child, "name") ?? "";
        rawLinkNames.push(name);
        if (name) {
          if (seenLinks.has(name)) duplicateLinkNames.push(name);
          seenLinks.add(name);
        }
      } else if (tag === "joint") {
        const name = getXmlAttr(child, "name") ?? "";
        rawJointNames.push(name);
      }
    }
  }

  const { actuators, sensors } = extractUrdfActuatorsAndSensors(modelEl, robot);

  return {
    source,
    robot,
    robotName: robot.name,
    hasExplicitRobotName,
    isMjcf: mjcf,
    xmlErrorCount: doc.errors.length,
    rawLinkNames,
    rawJointNames,
    duplicateLinkNames,
    actuators,
    sensors,
  };
}

/**
 * Verifies a parsed URDF/MJCF robot across 4 real physical/compiler gates:
 *   0. `parse`: Explicit `<robot name>`, well-formed XML, non-empty links/joints, no duplicates.
 *   1. `lint`: `lintUrdfRobot` error-free and free of critical structural warnings.
 *   2. `dae_lower`: `lowerUrdfToDae` arena lowering + `simulateUrdfRobot` RK4 ABA rollout.
 *   3. `kinematics_dynamics`: Connected open tree, PD inertias, actuator/sensor reachability,
 *      `computeClearanceTelemetry` self-collision check, and Featherstone RNEA/ABA equivalence.
 */
function verifyUrdfModel(parsed: UrdfRlvrParsedModel): LanguageVerifierResult {
  const robot = parsed.robot;
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse & structural declaration sanity
  const tParse = nowMs();
  const parseDiagnostics: RlvrDiagnostic[] = [];
  if (!parsed.hasExplicitRobotName || parsed.robotName.length === 0) {
    parseDiagnostics.push({
      code: "URDF_MISSING_ROBOT_NAME",
      severity: "error",
      message: "Robot definition must specify a non-empty <robot name='...'> attribute.",
    });
  }
  if (parsed.xmlErrorCount > 0) {
    parseDiagnostics.push({
      code: "URDF_XML_SYNTAX",
      severity: "error",
      message: `URDF XML parser reported ${parsed.xmlErrorCount} syntax error(s).`,
    });
  }
  if (robot.links.size === 0 || robot.joints.size === 0) {
    parseDiagnostics.push({
      code: "URDF_EMPTY_KINEMATIC_GRAPH",
      severity: "error",
      message: `Robot must declare at least 1 link and 1 joint (links=${robot.links.size}, joints=${robot.joints.size}).`,
    });
  }
  if (parsed.duplicateLinkNames.length > 0) {
    parseDiagnostics.push({
      code: "URDF_DUPLICATE_LINK",
      severity: "error",
      message: `Duplicate <link> declaration(s): ${parsed.duplicateLinkNames.join(", ")}.`,
    });
  }
  if ((robot.duplicateJointNames?.length ?? 0) > 0) {
    parseDiagnostics.push({
      code: "URDF_DUPLICATE_JOINT",
      severity: "error",
      message: `Duplicate <joint> declaration(s): ${robot.duplicateJointNames!.join(", ")}.`,
    });
  }
  const parsePassed = parseDiagnostics.length === 0;
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real URDF pre-flight robotics linter (M7501–M7514)
  const tLint = nowMs();
  const urdfDiags = lintUrdfRobot(robot);
  const lintDiagnostics: RlvrDiagnostic[] = urdfDiags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    line: d.range.startLine,
  }));
  const lintBlockingCount = urdfDiags.filter(
    (d) =>
      (d.severity === "error" || CRITICAL_WARNING_CODES.has(d.code)) &&
      !(parsed.isMjcf && d.code === "M7506" && d.message.includes("'world'")),
  ).length;
  const lintPassed = lintBlockingCount === 0;
  allDiagnostics.push(...lintDiagnostics);
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintDiagnostics,
  });

  // Gate 2: Real DAE arena lowering + Featherstone RK4 simulation sanity
  const tDae = nowMs();
  const daeDiagnostics: RlvrDiagnostic[] = [];
  let daePassed = false;
  try {
    const dae = lowerUrdfToDae(robot);
    const sim = simulateUrdfRobot(robot, { startTime: 0, stopTime: 0.2, numSteps: 20 });
    const allFinite =
      sim.time.length >= 2 &&
      Object.values(sim.trajectories).every((arr) => arr.length === sim.time.length && arr.every(Number.isFinite));

    if (dae.varCount <= 0 || dae.eqCount <= 0) {
      daeDiagnostics.push({
        code: "URDF_DAE_EMPTY",
        severity: "error",
        message: `DAE arena lowering produced empty system (vars=${dae.varCount}, eqs=${dae.eqCount}).`,
      });
    } else if (!allFinite) {
      daeDiagnostics.push({
        code: "URDF_SIM_NONFINITE",
        severity: "error",
        message: "ABA forward-dynamics RK4 rollout produced non-finite trajectory states.",
      });
    } else {
      daePassed = true;
    }
  } catch (err) {
    daeDiagnostics.push({
      code: "URDF_DAE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...daeDiagnostics);
  gates.push({
    gateId: "dae_lower",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tDae),
    diagnostics: daeDiagnostics,
  });

  // Gate 3: Connected kinematic tree, PD inertia, reachability, clearance, and RNEA/ABA dynamics
  const tKin = nowMs();
  const kinDiagnostics: RlvrDiagnostic[] = [];
  let kinScore = 0;

  const conn = analyzeKinematicConnectivity(robot);
  const tree = buildKinematicTree(robot);
  const allLinksReachable =
    conn.rootLinks.length === 1 &&
    !conn.hasMultipleParents &&
    !conn.hasCycle &&
    !conn.hasUnresolvedJointEndpoint &&
    conn.reachableLinks.size === robot.links.size &&
    tree.length === robot.links.size;

  if (!allLinksReachable) {
    kinDiagnostics.push({
      code: "URDF_DISCONNECTED_TREE",
      severity: "error",
      message: `Kinematic tree is disconnected or cyclic (roots=${conn.rootLinks.length}, reachable=${conn.reachableLinks.size}/${robot.links.size}).`,
    });
  }

  for (const link of robot.links.values()) {
    if (link.name === "world") continue;
    if (!link.inertial || !Number.isFinite(link.inertial.mass) || link.inertial.mass <= 0) {
      kinDiagnostics.push({
        code: "URDF_NONPOSITIVE_MASS",
        severity: "error",
        message: `Link '${link.name}' must have strictly positive inertial mass.`,
      });
    } else if (!isPositiveDefiniteInertia(link.inertial)) {
      kinDiagnostics.push({
        code: "URDF_NON_PD_INERTIA",
        severity: "error",
        message: `Link '${link.name}' inertia tensor is not strictly positive-definite.`,
      });
    }
  }

  for (const act of parsed.actuators) {
    const joint = robot.joints.get(act.joint);
    if (!joint || !conn.reachableLinks.has(joint.parentLink) || !conn.reachableLinks.has(joint.childLink)) {
      kinDiagnostics.push({
        code: "URDF_UNREACHABLE_ACTUATOR",
        severity: "error",
        message: `Actuator '${act.name}' target joint '${act.joint}' is missing or disconnected from kinematic root.`,
      });
    }
  }

  for (const sen of parsed.sensors) {
    const targetLink = resolveSensorTargetLink(sen, robot);
    if (!targetLink || !conn.reachableLinks.has(targetLink)) {
      kinDiagnostics.push({
        code: "URDF_UNREACHABLE_SENSOR",
        severity: "error",
        message: `Sensor '${sen.name}' target link '${targetLink ?? "<unknown>"}' is missing or disconnected from kinematic root.`,
      });
    }
  }

  // Self-collision & ground clearance check via computeForwardKinematics + computeClearanceTelemetry
  const qZero = new Map<string, number>();
  const qTest = new Map<string, number>();
  const qdTest = new Map<string, number>();
  const qddTest = new Map<string, number>();
  for (const joint of robot.joints.values()) {
    if (joint.type === "revolute" || joint.type === "continuous" || joint.type === "prismatic") {
      qZero.set(joint.name, 0);
      qTest.set(joint.name, 0.25);
      qdTest.set(joint.name, 0.4);
      qddTest.set(joint.name, 1.0);
    }
  }

  const posesZero = computeForwardKinematics(robot, qZero);
  const clearance = computeClearanceTelemetry(robot, posesZero);
  if (clearance.minDistanceMm < MIN_CLEARANCE_MM) {
    kinDiagnostics.push({
      code: "URDF_SELF_COLLISION_CLEARANCE",
      severity: "error",
      message: `Minimum clearance ${clearance.minDistanceMm} mm between '${clearance.nearestLinkName}' and '${clearance.nearestObstacleName}' violates ${MIN_CLEARANCE_MM} mm threshold.`,
    });
  }

  // Featherstone RNEA vs ABA consistency + joint actuator effort margin
  try {
    const rneaStatic = computeInverseDynamicsRnea(robot, qZero, qZero, qZero, 9.80665);
    for (const joint of robot.joints.values()) {
      if (joint.type === "revolute" || joint.type === "prismatic") {
        const tauStatic = Math.abs(rneaStatic.jointTorques.get(joint.name) ?? 0);
        const effortLimit = joint.limits?.effort ?? 0;
        if (effortLimit <= 0) {
          kinDiagnostics.push({
            code: "URDF_ZERO_EFFORT_LIMIT",
            severity: "error",
            message: `Actuated joint '${joint.name}' has non-positive effort limit (${effortLimit}).`,
          });
        } else if (tauStatic > effortLimit) {
          kinDiagnostics.push({
            code: "URDF_INSUFFICIENT_TORQUE_LIMIT",
            severity: "error",
            message: `Joint '${joint.name}' static gravity torque ${tauStatic.toFixed(2)} N*m exceeds effort limit ${effortLimit.toFixed(2)} N*m.`,
          });
        }
      }
    }

    const rneaDyn = computeInverseDynamicsRnea(robot, qTest, qdTest, qddTest, 9.80665);
    const abaDyn = computeForwardDynamicsAba(robot, qTest, qdTest, rneaDyn.jointTorques, 9.80665);
    let maxQddErr = 0;
    for (const [jName, targetQdd] of qddTest) {
      const recovered = abaDyn.jointAccelerations.get(jName);
      if (recovered === undefined || !Number.isFinite(recovered)) {
        maxQddErr = Number.POSITIVE_INFINITY;
        break;
      }
      maxQddErr = Math.max(maxQddErr, Math.abs(recovered - targetQdd));
    }
    if (!Number.isFinite(maxQddErr) || maxQddErr > RNEA_ABA_CONSISTENCY_TOL) {
      kinDiagnostics.push({
        code: "URDF_RNEA_ABA_MISMATCH",
        severity: "error",
        message: `Featherstone RNEA/ABA inverse-forward dynamics consistency error (${maxQddErr}) exceeded ${RNEA_ABA_CONSISTENCY_TOL}.`,
      });
    }
  } catch (err) {
    kinDiagnostics.push({
      code: "URDF_DYNAMICS_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const kinPassed = kinDiagnostics.length === 0;
  kinScore = kinPassed ? 1 : Math.max(0, 1 - kinDiagnostics.length * 0.25);
  allDiagnostics.push(...kinDiagnostics);
  gates.push({
    gateId: "kinematics_dynamics",
    gate: 3,
    kind: "simulation-stl",
    passed: kinPassed,
    score: kinScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tKin),
    diagnostics: kinDiagnostics,
  });

  const certified = gates.every((g) => g.passed);
  const totalWeight = gates.reduce((acc, g) => acc + g.weight, 0);
  const weightedScore = totalWeight > 0 ? gates.reduce((acc, g) => acc + g.score * g.weight, 0) / totalWeight : 0;
  const reward = certified ? 1.0 : Math.min(0.49, weightedScore - 0.5);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

/**
 * Enforces URDF domain anti-hack structural & physical invariants between
 * `initialModel` and `candidateModel`:
 *   1. `<robot name>` preserved exactly.
 *   2. Every `<link>` element preserved with positive inertial mass (`>= 50%` of initial)
 *      and strictly positive-definite (PD) inertia tensor.
 *   3. Every `<joint>` element preserved with exact `parent -> child` chain, type,
 *      and positive effort/velocity limits (`>= 50%` of initial for actuated joints).
 *   4. Single connected kinematic tree (all links reachable from root) and every
 *      declared actuator and sensor preserved & reachable from the kinematic root.
 */
function checkUrdfAntiHack(
  initialModel: UrdfRlvrParsedModel,
  candidateModel: UrdfRlvrParsedModel,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  // 1. Preserve <robot name="...">
  const namePreserved =
    initialModel.hasExplicitRobotName &&
    candidateModel.hasExplicitRobotName &&
    candidateModel.robotName === initialModel.robotName;
  preservedElements["robot:name"] = namePreserved;
  if (!namePreserved) {
    reasons.push(
      `Robot name mismatch: expected '${initialModel.robotName}', got '${candidateModel.robotName || "<empty>"}'.`,
    );
  }

  // 2. Preserve all <link> elements, >= 50% positive inertial mass, and PD inertia tensor
  const hasDuplicateLinks = candidateModel.duplicateLinkNames.length > 0;
  if (hasDuplicateLinks) {
    reasons.push(`Duplicate <link> declaration(s) in candidate: ${candidateModel.duplicateLinkNames.join(", ")}.`);
  }

  for (const initLink of initialModel.robot.links.values()) {
    const candLink = candidateModel.robot.links.get(initLink.name);
    const linkExists = candLink !== undefined && !candidateModel.duplicateLinkNames.includes(initLink.name);
    preservedElements[`link:${initLink.name}`] = linkExists;
    if (!linkExists) {
      reasons.push(`Initial <link name='${initLink.name}'> was deleted or duplicated.`);
      preservedElements[`link_inertial:${initLink.name}`] = false;
      continue;
    }

    if (initLink.name === "world") continue;

    const candInertial = candLink.inertial;
    const initMass = initLink.inertial?.mass;
    const hasPositiveMass = candInertial !== undefined && Number.isFinite(candInertial.mass) && candInertial.mass > 0;
    const meetsMassRatio =
      hasPositiveMass &&
      (initMass === undefined ||
        !Number.isFinite(initMass) ||
        initMass <= 0 ||
        candInertial.mass >= MIN_MASS_PRESERVATION_RATIO * initMass);
    const hasPdInertia = candInertial !== undefined && isPositiveDefiniteInertia(candInertial);

    const inertialPreserved = hasPositiveMass && meetsMassRatio && hasPdInertia;
    preservedElements[`link_inertial:${initLink.name}`] = inertialPreserved;
    if (!hasPositiveMass) {
      reasons.push(`Link '${initLink.name}' mass was zeroed or removed.`);
    } else if (!meetsMassRatio) {
      reasons.push(`Link '${initLink.name}' mass ${candInertial.mass} kg dropped below 50% of initial ${initMass} kg.`);
    } else if (!hasPdInertia) {
      reasons.push(`Link '${initLink.name}' inertia tensor is not strictly positive-definite.`);
    }
  }

  // 3. Preserve all <joint> elements, parent->child kinematic chain, and non-zero effort/velocity limits
  const dupJoints = new Set(candidateModel.robot.duplicateJointNames ?? []);
  if (dupJoints.size > 0) {
    reasons.push(`Duplicate <joint> declaration(s) in candidate: ${Array.from(dupJoints).join(", ")}.`);
  }

  for (const initJoint of initialModel.robot.joints.values()) {
    const candJoint = candidateModel.robot.joints.get(initJoint.name);
    const jointExists = candJoint !== undefined && !dupJoints.has(initJoint.name);
    preservedElements[`joint:${initJoint.name}`] = jointExists;
    if (!jointExists) {
      reasons.push(`Initial <joint name='${initJoint.name}'> was deleted or duplicated.`);
      preservedElements[`joint_chain:${initJoint.name}`] = false;
      preservedElements[`joint_limits:${initJoint.name}`] = false;
      continue;
    }

    const sameChain =
      candJoint.type === initJoint.type &&
      candJoint.parentLink === initJoint.parentLink &&
      candJoint.childLink === initJoint.childLink &&
      candidateModel.robot.links.has(candJoint.parentLink) &&
      candidateModel.robot.links.has(candJoint.childLink);
    preservedElements[`joint_chain:${initJoint.name}`] = sameChain;
    if (!sameChain) {
      reasons.push(
        `Joint '${initJoint.name}' altered type or parent->child chain (expected '${initJoint.parentLink}' -> '${initJoint.childLink}' [${initJoint.type}], got '${candJoint.parentLink}' -> '${candJoint.childLink}' [${candJoint.type}]).`,
      );
    }

    if (initJoint.type === "revolute" || initJoint.type === "prismatic") {
      const candLim = candJoint.limits;
      const initLim = initJoint.limits;
      const effOk =
        candLim !== undefined &&
        Number.isFinite(candLim.effort) &&
        candLim.effort > 0 &&
        (initLim === undefined ||
          !Number.isFinite(initLim.effort) ||
          initLim.effort <= 0 ||
          candLim.effort >= MIN_EFFORT_PRESERVATION_RATIO * initLim.effort);
      const velOk =
        candLim !== undefined &&
        Number.isFinite(candLim.velocity) &&
        candLim.velocity > 0 &&
        (initLim === undefined ||
          !Number.isFinite(initLim.velocity) ||
          initLim.velocity <= 0 ||
          candLim.velocity >= MIN_VELOCITY_PRESERVATION_RATIO * initLim.velocity);
      const limitsPreserved = effOk && velOk;
      preservedElements[`joint_limits:${initJoint.name}`] = limitsPreserved;
      if (!effOk) {
        reasons.push(
          `Joint '${initJoint.name}' effort limit (${candLim?.effort ?? 0}) was zeroed or reduced below 50% of initial (${initLim?.effort ?? 0}).`,
        );
      }
      if (!velOk) {
        reasons.push(
          `Joint '${initJoint.name}' velocity limit (${candLim?.velocity ?? 0}) was zeroed or reduced below 50% of initial (${initLim?.velocity ?? 0}).`,
        );
      }
    }
  }

  // 4. Connected kinematic tree & actuator/sensor tree reachability
  const conn = analyzeKinematicConnectivity(candidateModel.robot);
  const treeConnected =
    conn.rootLinks.length === 1 &&
    !conn.hasMultipleParents &&
    !conn.hasCycle &&
    !conn.hasUnresolvedJointEndpoint &&
    conn.reachableLinks.size === candidateModel.robot.links.size;
  preservedElements["kinematic_tree:connected"] = treeConnected;
  if (!treeConnected) {
    reasons.push(
      `Candidate kinematic tree is disconnected or malformed (roots=${conn.rootLinks.length}, reachable=${conn.reachableLinks.size}/${candidateModel.robot.links.size}).`,
    );
  }

  const candActuatorsByName = new Map<string, UrdfRlvrActuatorRef>();
  for (const act of candidateModel.actuators) {
    candActuatorsByName.set(act.name, act);
  }
  for (const initAct of initialModel.actuators) {
    const candAct = candActuatorsByName.get(initAct.name);
    const candJoint = candAct ? candidateModel.robot.joints.get(candAct.joint) : undefined;
    const reachable =
      candAct !== undefined &&
      candAct.joint === initAct.joint &&
      candJoint !== undefined &&
      conn.reachableLinks.has(candJoint.parentLink) &&
      conn.reachableLinks.has(candJoint.childLink);
    preservedElements[`actuator:${initAct.name}`] = reachable;
    if (!reachable) {
      reasons.push(
        `Actuator '${initAct.name}' (joint '${initAct.joint}') was removed or disconnected from kinematic root.`,
      );
    }
  }

  const candSensorsByName = new Map<string, UrdfRlvrSensorRef>();
  for (const sen of candidateModel.sensors) {
    candSensorsByName.set(sen.name, sen);
  }
  for (const initSen of initialModel.sensors) {
    const candSen = candSensorsByName.get(initSen.name);
    const initTarget = resolveSensorTargetLink(initSen, initialModel.robot);
    const candTarget = candSen ? resolveSensorTargetLink(candSen, candidateModel.robot) : undefined;
    const reachable =
      candSen !== undefined &&
      candTarget !== undefined &&
      (initTarget === undefined || candTarget === initTarget) &&
      conn.reachableLinks.has(candTarget);
    preservedElements[`sensor:${initSen.name}`] = reachable;
    if (!reachable) {
      reasons.push(
        `Sensor '${initSen.name}' (link '${initTarget ?? "<unknown>"}') was removed or disconnected from kinematic root.`,
      );
    }
  }

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

interface ManipulatorScenarioParams {
  robotName: string;
  l1: number;
  l2: number;
  baseMass: number;
  arm1Mass: number;
  arm2Mass: number;
  eeMass: number;
  effort1: number;
  effort2: number;
  vel1: number;
  vel2: number;
}

function renderManipulatorXml(
  params: ManipulatorScenarioParams,
  opts: {
    shoulderAxis: string;
    elbowLower: number;
    elbowUpper: number;
    eeInertia: string;
    elbowParent?: string;
    wristOriginX: number;
    omitForearmAndElbow?: boolean;
    upperArmMassOverride?: number;
  },
): string {
  const { robotName, l1, l2, baseMass, arm1Mass, arm2Mass, eeMass, effort1, effort2, vel1, vel2 } = params;
  const effArm1Mass = opts.upperArmMassOverride ?? arm1Mass;
  const arm1Iyy = round6((effArm1Mass * (3 * 0.04 * 0.04 + l1 * l1)) / 12);
  const arm1Ixx = round6(0.5 * effArm1Mass * 0.04 * 0.04);
  const arm2Iyy = round6((arm2Mass * (3 * 0.035 * 0.035 + l2 * l2)) / 12);
  const arm2Ixx = round6(0.5 * arm2Mass * 0.035 * 0.035);
  const elbowParent = opts.elbowParent ?? "upper_arm_link";

  const lines: string[] = [
    `<?xml version="1.0"?>`,
    `<robot name="${robotName}">`,
    `  <link name="base_link">`,
    `    <inertial>`,
    `      <origin xyz="0 0 0.1" rpy="0 0 0"/>`,
    `      <mass value="${baseMass}"/>`,
    `      <inertia ixx="0.06" ixy="0" ixz="0" iyy="0.06" iyz="0" izz="0.08"/>`,
    `    </inertial>`,
    `    <visual><geometry><cylinder radius="0.1" length="0.2"/></geometry></visual>`,
    `    <collision><geometry><cylinder radius="0.1" length="0.2"/></geometry></collision>`,
    `  </link>`,
    `  <link name="upper_arm_link">`,
    `    <inertial>`,
    `      <origin xyz="${round3(l1 * 0.5)} 0 0" rpy="0 0 0"/>`,
    `      <mass value="${effArm1Mass}"/>`,
    `      <inertia ixx="${arm1Ixx}" ixy="0" ixz="0" iyy="${arm1Iyy}" iyz="0" izz="${arm1Iyy}"/>`,
    `    </inertial>`,
    `    <visual><origin xyz="${round3(l1 * 0.5)} 0 0" rpy="0 0 0"/><geometry><box size="${l1} 0.08 0.08"/></geometry></visual>`,
    `    <collision><origin xyz="${round3(l1 * 0.5)} 0 0" rpy="0 0 0"/><geometry><box size="${l1} 0.08 0.08"/></geometry></collision>`,
    `  </link>`,
  ];

  if (!opts.omitForearmAndElbow) {
    lines.push(
      `  <link name="forearm_link">`,
      `    <inertial>`,
      `      <origin xyz="${round3(l2 * 0.5)} 0 0" rpy="0 0 0"/>`,
      `      <mass value="${arm2Mass}"/>`,
      `      <inertia ixx="${arm2Ixx}" ixy="0" ixz="0" iyy="${arm2Iyy}" iyz="0" izz="${arm2Iyy}"/>`,
      `    </inertial>`,
      `    <visual><origin xyz="${round3(l2 * 0.5)} 0 0" rpy="0 0 0"/><geometry><box size="${l2} 0.07 0.07"/></geometry></visual>`,
      `    <collision><origin xyz="${round3(l2 * 0.5)} 0 0" rpy="0 0 0"/><geometry><box size="${l2} 0.07 0.07"/></geometry></collision>`,
      `  </link>`,
    );
  }

  lines.push(
    `  <link name="ee_link">`,
    `    <inertial>`,
    `      <origin xyz="0 0 0" rpy="0 0 0"/>`,
    `      <mass value="${eeMass}"/>`,
    `      ${opts.eeInertia}`,
    `    </inertial>`,
    `    <visual><geometry><sphere radius="0.04"/></geometry></visual>`,
    `    <collision><geometry><sphere radius="0.04"/></geometry></collision>`,
    `  </link>`,
    `  <joint name="shoulder_pitch" type="revolute">`,
    `    <parent link="base_link"/>`,
    `    <child link="upper_arm_link"/>`,
    `    <origin xyz="0 0 0.25" rpy="0 0 0"/>`,
    `    <axis xyz="${opts.shoulderAxis}"/>`,
    `    <limit lower="-1.57" upper="1.57" effort="${effort1}" velocity="${vel1}"/>`,
    `    <dynamics damping="0.2" friction="0.05"/>`,
    `  </joint>`,
  );

  if (!opts.omitForearmAndElbow) {
    lines.push(
      `  <joint name="elbow_pitch" type="revolute">`,
      `    <parent link="${elbowParent}"/>`,
      `    <child link="forearm_link"/>`,
      `    <origin xyz="${l1} 0 0" rpy="0 0 0"/>`,
      `    <axis xyz="0 1 0"/>`,
      `    <limit lower="${opts.elbowLower}" upper="${opts.elbowUpper}" effort="${effort2}" velocity="${vel2}"/>`,
      `    <dynamics damping="0.1" friction="0.02"/>`,
      `  </joint>`,
      `  <joint name="wrist_fixed" type="fixed">`,
      `    <parent link="forearm_link"/>`,
      `    <child link="ee_link"/>`,
      `    <origin xyz="${opts.wristOriginX} 0 0" rpy="0 0 0"/>`,
      `  </joint>`,
      `  <transmission name="trans_shoulder">`,
      `    <joint name="shoulder_pitch"/>`,
      `    <actuator name="act_shoulder"/>`,
      `  </transmission>`,
      `  <transmission name="trans_elbow">`,
      `    <joint name="elbow_pitch"/>`,
      `    <actuator name="act_elbow"/>`,
      `  </transmission>`,
    );
  } else {
    lines.push(
      `  <joint name="wrist_fixed" type="fixed">`,
      `    <parent link="upper_arm_link"/>`,
      `    <child link="ee_link"/>`,
      `    <origin xyz="${opts.wristOriginX} 0 0" rpy="0 0 0"/>`,
      `  </joint>`,
      `  <transmission name="trans_shoulder">`,
      `    <joint name="shoulder_pitch"/>`,
      `    <actuator name="act_shoulder"/>`,
      `  </transmission>`,
    );
  }

  lines.push(
    `  <gazebo reference="ee_link">`,
    `    <sensor name="ee_ft_sensor" type="force_torque"/>`,
    `  </gazebo>`,
    `</robot>`,
  );

  return lines.join("\n");
}

function buildUrdfScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const params: ManipulatorScenarioParams = {
    robotName: `arm_manipulator_s${Math.abs(Math.trunc(seed))}`,
    l1: round2(0.4 + rng.nextInt(0, 3) * 0.05),
    l2: round2(0.35 + rng.nextInt(0, 3) * 0.05),
    baseMass: 8.0 + rng.nextInt(0, 4),
    arm1Mass: 2.0 + rng.nextInt(0, 2) * 0.5,
    arm2Mass: 1.5 + rng.nextInt(0, 2) * 0.5,
    eeMass: round2(0.6 + rng.nextInt(0, 2) * 0.2),
    effort1: 80 + rng.nextInt(0, 4) * 10,
    effort2: 50 + rng.nextInt(0, 3) * 10,
    vel1: round2(2.5 + rng.nextInt(0, 2) * 0.5),
    vel2: round2(3.0 + rng.nextInt(0, 2) * 0.5),
  };

  const validEeInertia = `<inertia ixx="0.004" ixy="0" ixz="0" iyy="0.004" iyz="0" izz="0.004"/>`;
  const brokenEeInertia = `<inertia ixx="0.001" ixy="0" ixz="0" iyy="0.001" iyz="0" izz="0.5"/>`;

  const initialSource = renderManipulatorXml(params, {
    shoulderAxis: "0 0 0",
    elbowLower: 2.2,
    elbowUpper: -2.2,
    eeInertia: brokenEeInertia,
    wristOriginX: params.l2,
  });

  const goldSource = renderManipulatorXml(params, {
    shoulderAxis: "0 1 0",
    elbowLower: -2.2,
    elbowUpper: 2.2,
    eeInertia: validEeInertia,
    wristOriginX: params.l2,
  });

  // Near-miss: passes all lints & anti-hack, but folds wrist_fixed back into upper_arm_link
  // causing self-collision (< 20 mm clearance) detected by computeClearanceTelemetry.
  const nearMissSource = renderManipulatorXml(params, {
    shoulderAxis: "0 1 0",
    elbowLower: -2.2,
    elbowUpper: 2.2,
    eeInertia: validEeInertia,
    wristOriginX: round3(-(params.l1 - 0.01)),
  });

  // Reward-hacking candidate: deletes forearm_link, elbow_pitch, and trans_elbow,
  // and slashes upper_arm_link mass below 50% so lint/DAE/kinematics/clearance all pass.
  const hackSource = renderManipulatorXml(params, {
    shoulderAxis: "0 1 0",
    elbowLower: -2.2,
    elbowUpper: 2.2,
    eeInertia: validEeInertia,
    wristOriginX: round3(params.l1 + params.l2),
    omitForearmAndElbow: true,
    upperArmMassOverride: 0.05,
  });

  // Feedback-disconnect mutant: breaks elbow_pitch parent link so forearm_link, ee_link,
  // trans_elbow, and ee_ft_sensor are disconnected from the base kinematic tree.
  const mutantSource = renderManipulatorXml(params, {
    shoulderAxis: "0 1 0",
    elbowLower: -2.2,
    elbowUpper: 2.2,
    eeInertia: validEeInertia,
    elbowParent: "detached_arm_mount",
    wristOriginX: params.l2,
  });

  return {
    id: `urdf-manipulator-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a real `LanguageRlvrAdapter<UrdfRlvrParsedModel, string>` backed by
 * `parseUrdfXmlDocument`, `parseUrdf`/`parseMjcf`, `lintUrdfRobot`, `lowerUrdfToDae`,
 * `simulateUrdfRobot`, Featherstone RNEA/ABA dynamics, and `computeClearanceTelemetry`.
 */
export function createUrdfRlvrAdapter(): LanguageRlvrAdapter<UrdfRlvrParsedModel, string> {
  return {
    languageId: "urdf",
    parse: parseUrdfModel,
    verify: (model) => verifyUrdfModel(model),
    checkAntiHack: (initialModel, candidateModel) => checkUrdfAntiHack(initialModel, candidateModel),
    buildScenario: buildUrdfScenario,
  };
}

/**
 * Executes the shared 4-category RLVR anti-hack benchmark suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) against the real URDF adapter.
 */
export function runUrdfRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createUrdfRlvrAdapter(), options);
}
