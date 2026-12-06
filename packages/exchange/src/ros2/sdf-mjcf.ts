// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SDFormat (SDF 1.9+) and MuJoCo XML (MJCF) Multibody Robotics Parsers,
 * Serializers, Physical Validator (inertia positive-definiteness & closed-loop detection),
 * and Bidirectional SDF <-> MJCF Converter.
 */

import { escapeXml, extractFirstElementText, extractXmlElements } from "../biochem/xml-utils.js";

export interface Pose6 {
  xyz: [number, number, number];
  rpy: [number, number, number];
}

export interface InertiaTensor {
  mass: number;
  com?: [number, number, number];
  ixx: number;
  iyy: number;
  izz: number;
  ixy: number;
  ixz: number;
  iyz: number;
}

export interface GeometryShape {
  kind: "box" | "sphere" | "cylinder" | "capsule" | "mesh";
  size?: [number, number, number];
  radius?: number;
  length?: number;
  uri?: string;
}

export interface SdfLink {
  name: string;
  pose: Pose6;
  inertial?: InertiaTensor;
  collisions: Array<{ name: string; pose?: Pose6; geometry: GeometryShape }>;
  visuals: Array<{ name: string; pose?: Pose6; geometry: GeometryShape }>;
}

export interface SdfJoint {
  name: string;
  type: "revolute" | "prismatic" | "fixed" | "ball" | "universal" | string;
  parent: string;
  child: string;
  pose?: Pose6;
  axis?: [number, number, number];
  lowerLimit?: number;
  upperLimit?: number;
  effortLimit?: number;
  velocityLimit?: number;
}

export interface SdfModel {
  name: string;
  pose?: Pose6;
  static?: boolean;
  links: SdfLink[];
  joints: SdfJoint[];
}

export interface SdfDocument {
  version: string;
  worldName?: string;
  gravity?: [number, number, number];
  models: SdfModel[];
}

export interface MjcfJoint {
  name: string;
  type: "hinge" | "slide" | "ball" | "free" | string;
  pos?: [number, number, number];
  axis?: [number, number, number];
  range?: [number, number];
  limited?: boolean;
}

export interface MjcfGeom {
  name?: string;
  type: "box" | "sphere" | "cylinder" | "capsule" | "plane" | "mesh" | string;
  size: number[];
  pos?: [number, number, number];
  mass?: number;
}

export interface MjcfBody {
  name: string;
  pos: [number, number, number];
  euler?: [number, number, number];
  inertial?: InertiaTensor;
  joints: MjcfJoint[];
  geoms: MjcfGeom[];
  children: MjcfBody[];
}

export interface MjcfActuator {
  kind: "motor" | "position" | "velocity" | string;
  name: string;
  joint: string;
  gear?: number;
  ctrlrange?: [number, number];
}

export interface MjcfEqualityConstraint {
  kind: "connect" | "weld" | "joint";
  name?: string;
  body1?: string;
  body2?: string;
  anchor?: [number, number, number];
}

export interface MjcfDocument {
  model: string;
  timestep?: number;
  gravity?: [number, number, number];
  bodies: MjcfBody[];
  actuators: MjcfActuator[];
  equalities: MjcfEqualityConstraint[];
}

export interface MultibodyValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  elementName?: string;
}

export interface MultibodyValidationResult {
  valid: boolean;
  hasClosedLoops: boolean;
  loopJoints: string[];
  issues: MultibodyValidationIssue[];
}

function parseNums(text: string | undefined, count: number, fill = 0): number[] {
  const vals = (text ?? "").trim().split(/\s+/).filter(Boolean).map(Number);
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(Number.isFinite(vals[i]) ? vals[i]! : fill);
  return out;
}

function parseVec3(text: string | undefined, fallback: [number, number, number] = [0, 0, 0]): [number, number, number] {
  if (!text) return fallback;
  const v = parseNums(text, 3);
  return [v[0]!, v[1]!, v[2]!];
}

function parsePose(text: string | undefined): Pose6 {
  const v = parseNums(text, 6);
  return { xyz: [v[0]!, v[1]!, v[2]!], rpy: [v[3]!, v[4]!, v[5]!] };
}

function parseSdfGeometry(body: string): GeometryShape {
  const geomEl = extractXmlElements(body, "geometry")[0];
  if (!geomEl) return { kind: "box", size: [0.1, 0.1, 0.1] };
  const boxEl = extractXmlElements(geomEl.body, "box")[0];
  if (boxEl) {
    return { kind: "box", size: parseVec3(extractFirstElementText(boxEl.body, "size"), [0.1, 0.1, 0.1]) };
  }
  const sphEl = extractXmlElements(geomEl.body, "sphere")[0];
  if (sphEl) {
    return { kind: "sphere", radius: Number(extractFirstElementText(sphEl.body, "radius") ?? 0.1) };
  }
  const cylEl = extractXmlElements(geomEl.body, "cylinder")[0];
  if (cylEl) {
    return {
      kind: "cylinder",
      radius: Number(extractFirstElementText(cylEl.body, "radius") ?? 0.05),
      length: Number(extractFirstElementText(cylEl.body, "length") ?? 0.2),
    };
  }
  const meshEl = extractXmlElements(geomEl.body, "mesh")[0];
  if (meshEl) {
    return { kind: "mesh", uri: extractFirstElementText(meshEl.body, "uri") ?? "" };
  }
  return { kind: "box", size: [0.1, 0.1, 0.1] };
}

// ── SDFormat Parser & Serializer ────────────────────────────────────────

export function parseSdf(xml: string): SdfDocument {
  const sdfEl = extractXmlElements(xml, "sdf")[0];
  const worldEl = extractXmlElements(xml, "world")[0];
  const gravityText = worldEl ? extractFirstElementText(worldEl.body, "gravity") : undefined;

  const modelEls = extractXmlElements(worldEl ? worldEl.body : xml, "model");
  const models: SdfModel[] = modelEls.map((mEl) => {
    const links: SdfLink[] = extractXmlElements(mEl.body, "link").map((lEl) => {
      const inertialEl = extractXmlElements(lEl.body, "inertial")[0];
      let inertial: InertiaTensor | undefined;
      if (inertialEl) {
        const mass = Number(extractFirstElementText(inertialEl.body, "mass") ?? 1);
        const inertiaEl = extractXmlElements(inertialEl.body, "inertia")[0];
        const comPose = extractFirstElementText(inertialEl.body, "pose");
        inertial = {
          mass,
          ...(comPose ? { com: parsePose(comPose).xyz } : {}),
          ixx: Number(extractFirstElementText(inertiaEl?.body ?? "", "ixx") ?? 0.01),
          iyy: Number(extractFirstElementText(inertiaEl?.body ?? "", "iyy") ?? 0.01),
          izz: Number(extractFirstElementText(inertiaEl?.body ?? "", "izz") ?? 0.01),
          ixy: Number(extractFirstElementText(inertiaEl?.body ?? "", "ixy") ?? 0),
          ixz: Number(extractFirstElementText(inertiaEl?.body ?? "", "ixz") ?? 0),
          iyz: Number(extractFirstElementText(inertiaEl?.body ?? "", "iyz") ?? 0),
        };
      }
      const collisions = extractXmlElements(lEl.body, "collision").map((cEl) => {
        const pTxt = extractFirstElementText(cEl.body, "pose");
        return {
          name: cEl.attrs["name"] ?? "collision",
          ...(pTxt ? { pose: parsePose(pTxt) } : {}),
          geometry: parseSdfGeometry(cEl.body),
        };
      });
      const visuals = extractXmlElements(lEl.body, "visual").map((vEl) => {
        const pTxt = extractFirstElementText(vEl.body, "pose");
        return {
          name: vEl.attrs["name"] ?? "visual",
          ...(pTxt ? { pose: parsePose(pTxt) } : {}),
          geometry: parseSdfGeometry(vEl.body),
        };
      });
      const poseText = extractFirstElementText(lEl.body, "pose");
      return {
        name: lEl.attrs["name"] ?? "link",
        pose: parsePose(poseText),
        ...(inertial ? { inertial } : {}),
        collisions,
        visuals,
      };
    });

    const joints: SdfJoint[] = extractXmlElements(mEl.body, "joint").map((jEl) => {
      const axisEl = extractXmlElements(jEl.body, "axis")[0];
      const limitEl = axisEl ? extractXmlElements(axisEl.body, "limit")[0] : undefined;
      const axisXyz = axisEl ? extractFirstElementText(axisEl.body, "xyz") : undefined;
      const poseText = extractFirstElementText(jEl.body, "pose");
      const lower = limitEl ? extractFirstElementText(limitEl.body, "lower") : undefined;
      const upper = limitEl ? extractFirstElementText(limitEl.body, "upper") : undefined;
      const effort = limitEl ? extractFirstElementText(limitEl.body, "effort") : undefined;
      const velocity = limitEl ? extractFirstElementText(limitEl.body, "velocity") : undefined;
      return {
        name: jEl.attrs["name"] ?? "joint",
        type: jEl.attrs["type"] ?? "revolute",
        parent: extractFirstElementText(jEl.body, "parent") ?? "world",
        child: extractFirstElementText(jEl.body, "child") ?? "",
        ...(poseText ? { pose: parsePose(poseText) } : {}),
        ...(axisXyz ? { axis: parseVec3(axisXyz, [0, 0, 1]) } : {}),
        ...(lower !== undefined ? { lowerLimit: Number(lower) } : {}),
        ...(upper !== undefined ? { upperLimit: Number(upper) } : {}),
        ...(effort !== undefined ? { effortLimit: Number(effort) } : {}),
        ...(velocity !== undefined ? { velocityLimit: Number(velocity) } : {}),
      };
    });

    const staticText = extractFirstElementText(mEl.body, "static");
    const mPose = extractFirstElementText(mEl.body, "pose");
    return {
      name: mEl.attrs["name"] ?? "model",
      ...(mPose ? { pose: parsePose(mPose) } : {}),
      ...(staticText ? { static: staticText === "true" || staticText === "1" } : {}),
      links,
      joints,
    };
  });

  return {
    version: sdfEl?.attrs["version"] ?? "1.9",
    ...(worldEl?.attrs["name"] ? { worldName: worldEl.attrs["name"] } : {}),
    ...(gravityText ? { gravity: parseVec3(gravityText, [0, 0, -9.81]) } : {}),
    models,
  };
}

function serializeSdfGeometry(g: GeometryShape, indent: string): string[] {
  if (g.kind === "sphere") {
    return [`${indent}<geometry><sphere><radius>${g.radius ?? 0.1}</radius></sphere></geometry>`];
  }
  if (g.kind === "cylinder") {
    return [
      `${indent}<geometry><cylinder><radius>${g.radius ?? 0.05}</radius><length>${g.length ?? 0.2}</length></cylinder></geometry>`,
    ];
  }
  if (g.kind === "mesh") {
    return [`${indent}<geometry><mesh><uri>${escapeXml(g.uri ?? "")}</uri></mesh></geometry>`];
  }
  const sz = g.size ?? [0.1, 0.1, 0.1];
  return [`${indent}<geometry><box><size>${sz.join(" ")}</size></box></geometry>`];
}

export function serializeSdf(doc: SdfDocument): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<sdf version="${escapeXml(doc.version || "1.9")}">`,
  ];
  const indent = doc.worldName ? "    " : "  ";
  if (doc.worldName) {
    lines.push(`  <world name="${escapeXml(doc.worldName)}">`);
    if (doc.gravity) lines.push(`    <gravity>${doc.gravity.join(" ")}</gravity>`);
  }

  for (const m of doc.models) {
    lines.push(`${indent}<model name="${escapeXml(m.name)}">`);
    if (m.static !== undefined) lines.push(`${indent}  <static>${m.static}</static>`);
    if (m.pose) lines.push(`${indent}  <pose>${m.pose.xyz.join(" ")} ${m.pose.rpy.join(" ")}</pose>`);
    for (const l of m.links) {
      lines.push(`${indent}  <link name="${escapeXml(l.name)}">`);
      lines.push(`${indent}    <pose>${l.pose.xyz.join(" ")} ${l.pose.rpy.join(" ")}</pose>`);
      if (l.inertial) {
        lines.push(`${indent}    <inertial>`);
        if (l.inertial.com) lines.push(`${indent}      <pose>${l.inertial.com.join(" ")} 0 0 0</pose>`);
        lines.push(`${indent}      <mass>${l.inertial.mass}</mass>`);
        lines.push(
          `${indent}      <inertia><ixx>${l.inertial.ixx}</ixx><iyy>${l.inertial.iyy}</iyy><izz>${l.inertial.izz}</izz><ixy>${l.inertial.ixy}</ixy><ixz>${l.inertial.ixz}</ixz><iyz>${l.inertial.iyz}</iyz></inertia>`,
        );
        lines.push(`${indent}    </inertial>`);
      }
      for (const c of l.collisions) {
        lines.push(
          `${indent}    <collision name="${escapeXml(c.name)}">`,
          ...serializeSdfGeometry(c.geometry, `${indent}      `),
          `${indent}    </collision>`,
        );
      }
      for (const v of l.visuals) {
        lines.push(
          `${indent}    <visual name="${escapeXml(v.name)}">`,
          ...serializeSdfGeometry(v.geometry, `${indent}      `),
          `${indent}    </visual>`,
        );
      }
      lines.push(`${indent}  </link>`);
    }
    for (const j of m.joints) {
      lines.push(`${indent}  <joint name="${escapeXml(j.name)}" type="${escapeXml(j.type)}">`);
      lines.push(`${indent}    <parent>${escapeXml(j.parent)}</parent>`);
      lines.push(`${indent}    <child>${escapeXml(j.child)}</child>`);
      if (j.pose) lines.push(`${indent}    <pose>${j.pose.xyz.join(" ")} ${j.pose.rpy.join(" ")}</pose>`);
      if (j.axis || j.lowerLimit !== undefined || j.upperLimit !== undefined) {
        lines.push(`${indent}    <axis>`);
        if (j.axis) lines.push(`${indent}      <xyz>${j.axis.join(" ")}</xyz>`);
        if (j.lowerLimit !== undefined || j.upperLimit !== undefined) {
          lines.push(
            `${indent}      <limit>${j.lowerLimit !== undefined ? `<lower>${j.lowerLimit}</lower>` : ""}${j.upperLimit !== undefined ? `<upper>${j.upperLimit}</upper>` : ""}</limit>`,
          );
        }
        lines.push(`${indent}    </axis>`);
      }
      lines.push(`${indent}  </joint>`);
    }
    lines.push(`${indent}</model>`);
  }

  if (doc.worldName) lines.push("  </world>");
  lines.push("</sdf>");
  return lines.join("\n") + "\n";
}

// ── MuJoCo XML (MJCF) Parser & Serializer ───────────────────────────────

function parseMjcfBodies(xmlScope: string): MjcfBody[] {
  const bodies: MjcfBody[] = [];
  for (const bEl of extractXmlElements(xmlScope, "body")) {
    const childBodyEls = extractXmlElements(bEl.body, "body");
    // Filter out inner body text before extracting this body's direct joints/geoms/inertial
    let directBody = bEl.body;
    for (const cb of childBodyEls) {
      directBody = directBody.replace(bEl.body.slice(cb.start, cb.end), "");
    }

    const inEl = extractXmlElements(directBody, "inertial")[0];
    let inertial: InertiaTensor | undefined;
    if (inEl) {
      const diag = parseVec3(inEl.attrs["diaginertia"], [0.01, 0.01, 0.01]);
      const full = inEl.attrs["fullinertia"] ? parseNums(inEl.attrs["fullinertia"], 6) : undefined;
      inertial = {
        mass: Number(inEl.attrs["mass"] ?? 1),
        ...(inEl.attrs["pos"] ? { com: parseVec3(inEl.attrs["pos"]) } : {}),
        ixx: full ? full[0]! : diag[0],
        iyy: full ? full[1]! : diag[1],
        izz: full ? full[2]! : diag[2],
        ixy: full ? full[3]! : 0,
        ixz: full ? full[4]! : 0,
        iyz: full ? full[5]! : 0,
      };
    }

    const joints: MjcfJoint[] = extractXmlElements(directBody, "joint").map((jEl) => {
      const range = jEl.attrs["range"] ? parseNums(jEl.attrs["range"], 2) : undefined;
      return {
        name: jEl.attrs["name"] ?? "joint",
        type: jEl.attrs["type"] ?? "hinge",
        ...(jEl.attrs["pos"] ? { pos: parseVec3(jEl.attrs["pos"]) } : {}),
        ...(jEl.attrs["axis"] ? { axis: parseVec3(jEl.attrs["axis"], [0, 0, 1]) } : {}),
        ...(range ? { range: [range[0]!, range[1]!] } : {}),
        ...(jEl.attrs["limited"] !== undefined ? { limited: jEl.attrs["limited"] === "true" } : {}),
      };
    });

    const geoms: MjcfGeom[] = extractXmlElements(directBody, "geom").map((gEl) => ({
      ...(gEl.attrs["name"] ? { name: gEl.attrs["name"] } : {}),
      type: gEl.attrs["type"] ?? "sphere",
      size: gEl.attrs["size"] ? gEl.attrs["size"].trim().split(/\s+/).map(Number) : [0.05],
      ...(gEl.attrs["pos"] ? { pos: parseVec3(gEl.attrs["pos"]) } : {}),
      ...(gEl.attrs["mass"] !== undefined ? { mass: Number(gEl.attrs["mass"]) } : {}),
    }));

    bodies.push({
      name: bEl.attrs["name"] ?? "body",
      pos: parseVec3(bEl.attrs["pos"], [0, 0, 0]),
      ...(bEl.attrs["euler"] ? { euler: parseVec3(bEl.attrs["euler"]) } : {}),
      ...(inertial ? { inertial } : {}),
      joints,
      geoms,
      children: parseMjcfBodies(bEl.body),
    });
  }
  return bodies;
}

export function parseMjcf(xml: string): MjcfDocument {
  const root = extractXmlElements(xml, "mujoco")[0];
  const opt = extractXmlElements(xml, "option")[0];
  const worldbody = extractXmlElements(xml, "worldbody")[0];
  const bodies = worldbody ? parseMjcfBodies(worldbody.body) : [];

  const actuators: MjcfActuator[] = [];
  const actBlock = extractXmlElements(xml, "actuator")[0];
  if (actBlock) {
    for (const kind of ["motor", "position", "velocity"] as const) {
      for (const aEl of extractXmlElements(actBlock.body, kind)) {
        const cr = aEl.attrs["ctrlrange"] ? parseNums(aEl.attrs["ctrlrange"], 2) : undefined;
        actuators.push({
          kind,
          name: aEl.attrs["name"] ?? `${kind}_${actuators.length}`,
          joint: aEl.attrs["joint"] ?? "",
          ...(aEl.attrs["gear"] !== undefined ? { gear: Number(aEl.attrs["gear"]) } : {}),
          ...(cr ? { ctrlrange: [cr[0]!, cr[1]!] } : {}),
        });
      }
    }
  }

  const equalities: MjcfEqualityConstraint[] = [];
  const eqBlock = extractXmlElements(xml, "equality")[0];
  if (eqBlock) {
    for (const kind of ["connect", "weld", "joint"] as const) {
      for (const eEl of extractXmlElements(eqBlock.body, kind)) {
        equalities.push({
          kind,
          ...(eEl.attrs["name"] ? { name: eEl.attrs["name"] } : {}),
          ...(eEl.attrs["body1"] ? { body1: eEl.attrs["body1"] } : {}),
          ...(eEl.attrs["body2"] ? { body2: eEl.attrs["body2"] } : {}),
          ...(eEl.attrs["anchor"] ? { anchor: parseVec3(eEl.attrs["anchor"]) } : {}),
        });
      }
    }
  }

  return {
    model: root?.attrs["model"] ?? "mujoco_model",
    ...(opt?.attrs["timestep"] !== undefined ? { timestep: Number(opt.attrs["timestep"]) } : {}),
    ...(opt?.attrs["gravity"] ? { gravity: parseVec3(opt.attrs["gravity"], [0, 0, -9.81]) } : {}),
    bodies,
    actuators,
    equalities,
  };
}

function serializeMjcfBody(b: MjcfBody, indent: string): string[] {
  const attrs = [`name="${escapeXml(b.name)}"`, `pos="${b.pos.join(" ")}"`];
  if (b.euler) attrs.push(`euler="${b.euler.join(" ")}"`);
  const lines = [`${indent}<body ${attrs.join(" ")}>`];
  if (b.inertial) {
    const pos = b.inertial.com ? ` pos="${b.inertial.com.join(" ")}"` : "";
    lines.push(
      `${indent}  <inertial${pos} mass="${b.inertial.mass}" fullinertia="${b.inertial.ixx} ${b.inertial.iyy} ${b.inertial.izz} ${b.inertial.ixy} ${b.inertial.ixz} ${b.inertial.iyz}" />`,
    );
  }
  for (const j of b.joints) {
    const jAttrs = [`name="${escapeXml(j.name)}"`, `type="${escapeXml(j.type)}"`];
    if (j.pos) jAttrs.push(`pos="${j.pos.join(" ")}"`);
    if (j.axis) jAttrs.push(`axis="${j.axis.join(" ")}"`);
    if (j.range) jAttrs.push(`range="${j.range.join(" ")}"`);
    if (j.limited !== undefined) jAttrs.push(`limited="${j.limited}"`);
    lines.push(`${indent}  <joint ${jAttrs.join(" ")} />`);
  }
  for (const g of b.geoms) {
    const gAttrs = [`type="${escapeXml(g.type)}"`, `size="${g.size.join(" ")}"`];
    if (g.name) gAttrs.unshift(`name="${escapeXml(g.name)}"`);
    if (g.pos) gAttrs.push(`pos="${g.pos.join(" ")}"`);
    if (g.mass !== undefined) gAttrs.push(`mass="${g.mass}"`);
    lines.push(`${indent}  <geom ${gAttrs.join(" ")} />`);
  }
  for (const ch of b.children) {
    lines.push(...serializeMjcfBody(ch, `${indent}  `));
  }
  lines.push(`${indent}</body>`);
  return lines;
}

export function serializeMjcf(doc: MjcfDocument): string {
  const lines: string[] = [`<mujoco model="${escapeXml(doc.model)}">`];
  if (doc.timestep !== undefined || doc.gravity) {
    const optAttrs: string[] = [];
    if (doc.timestep !== undefined) optAttrs.push(`timestep="${doc.timestep}"`);
    if (doc.gravity) optAttrs.push(`gravity="${doc.gravity.join(" ")}"`);
    lines.push(`  <option ${optAttrs.join(" ")} />`);
  }
  lines.push("  <worldbody>");
  for (const b of doc.bodies) lines.push(...serializeMjcfBody(b, "    "));
  lines.push("  </worldbody>");
  if (doc.equalities.length > 0) {
    lines.push("  <equality>");
    for (const eq of doc.equalities) {
      const attrs: string[] = [];
      if (eq.name) attrs.push(`name="${escapeXml(eq.name)}"`);
      if (eq.body1) attrs.push(`body1="${escapeXml(eq.body1)}"`);
      if (eq.body2) attrs.push(`body2="${escapeXml(eq.body2)}"`);
      if (eq.anchor) attrs.push(`anchor="${eq.anchor.join(" ")}"`);
      lines.push(`    <${eq.kind} ${attrs.join(" ")} />`);
    }
    lines.push("  </equality>");
  }
  if (doc.actuators.length > 0) {
    lines.push("  <actuator>");
    for (const a of doc.actuators) {
      const attrs = [`name="${escapeXml(a.name)}"`, `joint="${escapeXml(a.joint)}"`];
      if (a.gear !== undefined) attrs.push(`gear="${a.gear}"`);
      if (a.ctrlrange) attrs.push(`ctrlrange="${a.ctrlrange.join(" ")}"`);
      lines.push(`    <${a.kind} ${attrs.join(" ")} />`);
    }
    lines.push("  </actuator>");
  }
  lines.push("</mujoco>");
  return lines.join("\n") + "\n";
}

// ── Validator & Bidirectional SDF <-> MJCF Converter ────────────────────

function checkInertia(name: string, inrt: InertiaTensor, issues: MultibodyValidationIssue[]) {
  if (inrt.mass <= 0) {
    issues.push({
      severity: "error",
      code: "MB_NONPOSITIVE_MASS",
      elementName: name,
      message: `Link/body '${name}' must have positive mass.`,
    });
  }
  if (inrt.ixx <= 0 || inrt.iyy <= 0 || inrt.izz <= 0) {
    issues.push({
      severity: "error",
      code: "MB_NONPOSITIVE_INERTIA",
      elementName: name,
      message: `Principal inertias on '${name}' must be positive.`,
    });
  }
  if (
    inrt.ixx + inrt.iyy < inrt.izz - 1e-9 ||
    inrt.iyy + inrt.izz < inrt.ixx - 1e-9 ||
    inrt.izz + inrt.ixx < inrt.iyy - 1e-9
  ) {
    issues.push({
      severity: "error",
      code: "MB_INERTIA_TRIANGLE_INEQ",
      elementName: name,
      message: `Inertia tensor on '${name}' violates triangle inequality (Ixx+Iyy >= Izz).`,
    });
  }
  // Sylvester's criterion for 3x3 symmetric positive-definiteness
  const d1 = inrt.ixx;
  const d2 = inrt.ixx * inrt.iyy - inrt.ixy * inrt.ixy;
  const d3 =
    inrt.ixx * (inrt.iyy * inrt.izz - inrt.iyz * inrt.iyz) -
    inrt.ixy * (inrt.ixy * inrt.izz - inrt.iyz * inrt.ixz) +
    inrt.ixz * (inrt.ixy * inrt.iyz - inrt.iyy * inrt.ixz);
  if (d1 <= 0 || d2 <= 0 || d3 <= 0) {
    issues.push({
      severity: "error",
      code: "MB_INERTIA_NOT_PD",
      elementName: name,
      message: `Inertia tensor on '${name}' is not positive-definite.`,
    });
  }
}

export function validateMultibodyModel(model: SdfModel | MjcfDocument): MultibodyValidationResult {
  const issues: MultibodyValidationIssue[] = [];
  const loopJoints: string[] = [];

  if ("links" in model) {
    const linkNames = new Set(model.links.map((l) => l.name));
    linkNames.add("world");
    for (const l of model.links) {
      if (l.inertial) checkInertia(l.name, l.inertial, issues);
    }

    const childParentCount = new Map<string, number>();
    for (const j of model.joints) {
      if (!linkNames.has(j.parent) || !linkNames.has(j.child)) {
        issues.push({
          severity: "error",
          code: "MB_DANGLING_JOINT",
          elementName: j.name,
          message: `Joint '${j.name}' references missing link (${j.parent} -> ${j.child}).`,
        });
      }
      const cnt = (childParentCount.get(j.child) ?? 0) + 1;
      childParentCount.set(j.child, cnt);
      if (cnt > 1) loopJoints.push(j.name);
    }
  } else {
    const bodyNames = new Set<string>();
    const jointNames = new Set<string>();
    const walk = (b: MjcfBody) => {
      bodyNames.add(b.name);
      if (b.inertial) checkInertia(b.name, b.inertial, issues);
      for (const j of b.joints) jointNames.add(j.name);
      for (const ch of b.children) walk(ch);
    };
    for (const b of model.bodies) walk(b);
    for (const eq of model.equalities) {
      if (eq.body1 && !bodyNames.has(eq.body1)) {
        issues.push({
          severity: "error",
          code: "MB_DANGLING_EQUALITY",
          message: `Equality references missing body '${eq.body1}'.`,
        });
      }
      if (eq.body2 && !bodyNames.has(eq.body2)) {
        issues.push({
          severity: "error",
          code: "MB_DANGLING_EQUALITY",
          message: `Equality references missing body '${eq.body2}'.`,
        });
      }
      loopJoints.push(eq.name ?? `${eq.body1 ?? ""}_${eq.body2 ?? ""}`);
    }
    for (const act of model.actuators) {
      if (!jointNames.has(act.joint)) {
        issues.push({
          severity: "error",
          code: "MB_DANGLING_ACTUATOR",
          elementName: act.name,
          message: `Actuator '${act.name}' references missing joint '${act.joint}'.`,
        });
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    hasClosedLoops: loopJoints.length > 0,
    loopJoints,
    issues,
  };
}

function geometryToMjcfGeom(g: GeometryShape, name: string): MjcfGeom {
  if (g.kind === "sphere") return { name, type: "sphere", size: [g.radius ?? 0.1] };
  if (g.kind === "cylinder") return { name, type: "cylinder", size: [g.radius ?? 0.05, (g.length ?? 0.2) / 2] };
  if (g.kind === "mesh") return { name, type: "mesh", size: [1] };
  const s = g.size ?? [0.1, 0.1, 0.1];
  return { name, type: "box", size: [s[0] / 2, s[1] / 2, s[2] / 2] };
}

function mjcfGeomToSdfGeometry(g: MjcfGeom): GeometryShape {
  if (g.type === "sphere") return { kind: "sphere", radius: g.size[0] ?? 0.1 };
  if (g.type === "cylinder") return { kind: "cylinder", radius: g.size[0] ?? 0.05, length: (g.size[1] ?? 0.1) * 2 };
  if (g.type === "mesh") return { kind: "mesh", uri: g.name ?? "mesh.stl" };
  const hx = g.size[0] ?? 0.05;
  const hy = g.size[1] ?? hx;
  const hz = g.size[2] ?? hx;
  return { kind: "box", size: [hx * 2, hy * 2, hz * 2] };
}

export function sdfToMjcf(sdf: SdfDocument): MjcfDocument {
  const model = sdf.models[0];
  if (!model) return { model: "empty", bodies: [], actuators: [], equalities: [] };

  const linkMap = new Map<string, SdfLink>();
  for (const l of model.links) linkMap.set(l.name, l);

  const treeChildren = new Map<string, Array<{ link: SdfLink; joint: SdfJoint }>>();
  const hasTreeParent = new Set<string>();
  const equalities: MjcfEqualityConstraint[] = [];

  for (const j of model.joints) {
    if (hasTreeParent.has(j.child)) {
      // Closed-loop joint becomes an MJCF equality constraint
      equalities.push({
        kind: j.type === "fixed" ? "weld" : "connect",
        name: j.name,
        body1: j.parent,
        body2: j.child,
        anchor: j.pose?.xyz ?? [0, 0, 0],
      });
      continue;
    }
    hasTreeParent.add(j.child);
    const childLink = linkMap.get(j.child);
    if (!childLink) continue;
    const list = treeChildren.get(j.parent) ?? [];
    list.push({ link: childLink, joint: j });
    treeChildren.set(j.parent, list);
  }

  const buildBody = (link: SdfLink, incomingJoint?: SdfJoint): MjcfBody => {
    const joints: MjcfJoint[] = [];
    if (incomingJoint && incomingJoint.type !== "fixed") {
      joints.push({
        name: incomingJoint.name,
        type: incomingJoint.type === "prismatic" ? "slide" : incomingJoint.type === "ball" ? "ball" : "hinge",
        ...(incomingJoint.axis ? { axis: incomingJoint.axis } : {}),
        ...(incomingJoint.lowerLimit !== undefined && incomingJoint.upperLimit !== undefined
          ? { range: [incomingJoint.lowerLimit, incomingJoint.upperLimit], limited: true }
          : {}),
      });
    }
    const geoms = (link.collisions.length > 0 ? link.collisions : link.visuals).map((c) =>
      geometryToMjcfGeom(c.geometry, c.name),
    );
    const children = (treeChildren.get(link.name) ?? []).map((ch) => buildBody(ch.link, ch.joint));
    return {
      name: link.name,
      pos: link.pose.xyz,
      ...(link.inertial ? { inertial: link.inertial } : {}),
      joints,
      geoms,
      children,
    };
  };

  const roots: MjcfBody[] = [];
  for (const l of model.links) {
    if (!hasTreeParent.has(l.name)) {
      const worldJoint = model.joints.find((j) => j.parent === "world" && j.child === l.name);
      roots.push(buildBody(l, worldJoint));
    }
  }
  for (const ch of treeChildren.get("world") ?? []) {
    if (!roots.some((r) => r.name === ch.link.name)) {
      roots.push(buildBody(ch.link, ch.joint));
    }
  }

  return {
    model: model.name,
    ...(sdf.gravity ? { gravity: sdf.gravity } : {}),
    bodies: roots,
    actuators: [],
    equalities,
  };
}

export function mjcfToSdf(mjcf: MjcfDocument): SdfDocument {
  const links: SdfLink[] = [];
  const joints: SdfJoint[] = [];

  const visit = (b: MjcfBody, parentName: string) => {
    const shapes = b.geoms.map((g, i) => ({
      name: g.name ?? `${b.name}_geom_${i}`,
      geometry: mjcfGeomToSdfGeometry(g),
    }));
    links.push({
      name: b.name,
      pose: { xyz: b.pos, rpy: b.euler ?? [0, 0, 0] },
      ...(b.inertial ? { inertial: b.inertial } : {}),
      collisions: shapes,
      visuals: shapes,
    });
    if (parentName !== "world") {
      const j = b.joints[0];
      joints.push({
        name: j?.name ?? `${parentName}_to_${b.name}`,
        type: !j ? "fixed" : j.type === "slide" ? "prismatic" : j.type === "ball" ? "ball" : "revolute",
        parent: parentName,
        child: b.name,
        ...(j?.axis ? { axis: j.axis } : {}),
        ...(j?.range ? { lowerLimit: j.range[0], upperLimit: j.range[1] } : {}),
      });
    }
    for (const ch of b.children) visit(ch, b.name);
  };

  for (const b of mjcf.bodies) visit(b, "world");

  for (const eq of mjcf.equalities) {
    if (eq.body1 && eq.body2) {
      joints.push({
        name: eq.name ?? `loop_${eq.body1}_${eq.body2}`,
        type: eq.kind === "weld" ? "fixed" : "ball",
        parent: eq.body1,
        child: eq.body2,
        ...(eq.anchor ? { pose: { xyz: eq.anchor, rpy: [0, 0, 0] } } : {}),
      });
    }
  }

  return {
    version: "1.9",
    ...(mjcf.gravity ? { worldName: "default", gravity: mjcf.gravity } : {}),
    models: [{ name: mjcf.model, links, joints }],
  };
}
