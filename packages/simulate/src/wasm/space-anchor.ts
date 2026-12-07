// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Canonical Space Anchor Manifest (`space.anchor.json`).
 *
 * Binds a Space's visual 3D environment (`.spz` Gaussian Splat, IFC facility, or glTF)
 * to a deterministic MuJoCo physics proxy (`worldbody` floor, static collision boxes,
 * robot spawn pose, goal zone, semantic keep-out safety zones, and SysML v2 requirement bindings)
 * in a single shared world coordinate frame.
 */

export interface SpaceVisualSceneRef {
  kind: "splat" | "ifc" | "gltf" | "procedural";
  url: string;
  position?: [number, number, number] | undefined;
  rotation?: [number, number, number] | undefined;
  scale?: number | [number, number, number] | undefined;
}

export interface SpaceStaticBoxSpec {
  id: string;
  min: [number, number, number];
  max: [number, number, number];
  friction?: number | undefined;
}

export interface SpacePhysicsProxySpec {
  mjcfInclude?: string | undefined;
  floorZ: number;
  gravity: [number, number, number];
  staticBoxes?: SpaceStaticBoxSpec[] | undefined;
}

export interface SpaceKeepOutZone {
  id: string;
  label?: string | undefined;
  /** Axis-aligned bounding box [minXYZ, maxXYZ] in MuJoCo Z-up world coordinates (meters). */
  box: [[number, number, number], [number, number, number]];
  /** Minimum required clearance distance (meters) from any robot body (default: 0.05). */
  minClearanceM?: number | undefined;
}

export interface SpaceGoalZone {
  id?: string | undefined;
  pos: [number, number, number];
  radius: number;
}

export interface SpaceRobotSpawnAnchor {
  pos: [number, number, number];
  /** Quaternion [w, x, y, z] in MuJoCo convention. */
  quat?: [number, number, number, number] | undefined;
}

export interface SpaceRequirementBinding {
  requirementId: string;
  title?: string | undefined;
  gateKind:
    | "min_base_height"
    | "min_keepout_clearance"
    | "max_contact_force"
    | "max_peak_torque"
    | "goal_reach";
  threshold: number;
}

export interface SpaceAnchorManifest {
  schemaVersion: "1.0.0";
  spaceId: string;
  visualScene?: SpaceVisualSceneRef | undefined;
  physicsProxy: SpacePhysicsProxySpec;
  anchors: {
    robotSpawn: SpaceRobotSpawnAnchor;
    goalZone?: SpaceGoalZone | undefined;
    keepOutZones?: SpaceKeepOutZone[] | undefined;
  };
  requirementBindings?: SpaceRequirementBinding[] | undefined;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isVec3(val: unknown): val is [number, number, number] {
  return (
    Array.isArray(val) &&
    val.length === 3 &&
    typeof val[0] === "number" &&
    Number.isFinite(val[0]) &&
    typeof val[1] === "number" &&
    Number.isFinite(val[1]) &&
    typeof val[2] === "number" &&
    Number.isFinite(val[2])
  );
}

function isVec4(val: unknown): val is [number, number, number, number] {
  return (
    Array.isArray(val) &&
    val.length === 4 &&
    typeof val[0] === "number" &&
    Number.isFinite(val[0]) &&
    typeof val[1] === "number" &&
    Number.isFinite(val[1]) &&
    typeof val[2] === "number" &&
    Number.isFinite(val[2]) &&
    typeof val[3] === "number" &&
    Number.isFinite(val[3])
  );
}

const VALID_VISUAL_KINDS = new Set(["splat", "ifc", "gltf", "procedural"]);
const VALID_GATE_KINDS = new Set([
  "min_base_height",
  "min_keepout_clearance",
  "max_contact_force",
  "max_peak_torque",
  "goal_reach",
]);

export function validateSpaceAnchorManifest(
  raw: unknown,
): { ok: true; manifest: SpaceAnchorManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["Space anchor manifest must be a JSON object."] };
  }

  if (raw["schemaVersion"] !== "1.0.0") {
    errors.push(`Unsupported schemaVersion '${String(raw["schemaVersion"])}' (expected '1.0.0').`);
  }
  if (typeof raw["spaceId"] !== "string" || raw["spaceId"].trim().length === 0) {
    errors.push("spaceId must be a non-empty string.");
  }

  if (raw["visualScene"] !== undefined) {
    const vs = raw["visualScene"];
    if (!isRecord(vs)) {
      errors.push("visualScene must be an object when provided.");
    } else {
      if (typeof vs["kind"] !== "string" || !VALID_VISUAL_KINDS.has(vs["kind"])) {
        errors.push("visualScene.kind must be one of 'splat' | 'ifc' | 'gltf' | 'procedural'.");
      }
      if (typeof vs["url"] !== "string" || vs["url"].trim().length === 0) {
        errors.push("visualScene.url must be a non-empty string.");
      }
      if (vs["position"] !== undefined && !isVec3(vs["position"])) {
        errors.push("visualScene.position must be a finite [x, y, z] tuple.");
      }
      if (vs["rotation"] !== undefined && !isVec3(vs["rotation"])) {
        errors.push("visualScene.rotation must be a finite [rx, ry, rz] tuple.");
      }
      if (
        vs["scale"] !== undefined &&
        !(typeof vs["scale"] === "number" && Number.isFinite(vs["scale"])) &&
        !isVec3(vs["scale"])
      ) {
        errors.push("visualScene.scale must be a finite number or [sx, sy, sz] tuple.");
      }
    }
  }

  const pp = raw["physicsProxy"];
  if (!isRecord(pp)) {
    errors.push("physicsProxy is required and must be an object.");
  } else {
    if (typeof pp["floorZ"] !== "number" || !Number.isFinite(pp["floorZ"])) {
      errors.push("physicsProxy.floorZ must be a finite number.");
    }
    if (!isVec3(pp["gravity"])) {
      errors.push("physicsProxy.gravity must be a finite [gx, gy, gz] tuple.");
    }
    if (pp["staticBoxes"] !== undefined) {
      if (!Array.isArray(pp["staticBoxes"])) {
        errors.push("physicsProxy.staticBoxes must be an array.");
      } else {
        pp["staticBoxes"].forEach((boxItem, idx) => {
          if (!isRecord(boxItem) || typeof boxItem["id"] !== "string" || !isVec3(boxItem["min"]) || !isVec3(boxItem["max"])) {
            errors.push(`physicsProxy.staticBoxes[${idx}] must have id, min[3], and max[3].`);
          }
        });
      }
    }
  }

  const anchors = raw["anchors"];
  if (!isRecord(anchors)) {
    errors.push("anchors is required and must be an object.");
  } else {
    const spawn = anchors["robotSpawn"];
    if (!isRecord(spawn) || !isVec3(spawn["pos"])) {
      errors.push("anchors.robotSpawn.pos must be a finite [x, y, z] tuple.");
    } else if (spawn["quat"] !== undefined && !isVec4(spawn["quat"])) {
      errors.push("anchors.robotSpawn.quat must be a finite [w, x, y, z] tuple.");
    }

    if (anchors["goalZone"] !== undefined) {
      const gz = anchors["goalZone"];
      if (!isRecord(gz) || !isVec3(gz["pos"]) || typeof gz["radius"] !== "number" || !(gz["radius"] > 0)) {
        errors.push("anchors.goalZone must have pos[3] and positive radius.");
      }
    }

    if (anchors["keepOutZones"] !== undefined) {
      if (!Array.isArray(anchors["keepOutZones"])) {
        errors.push("anchors.keepOutZones must be an array.");
      } else {
        anchors["keepOutZones"].forEach((kz, idx) => {
          if (
            !isRecord(kz) ||
            typeof kz["id"] !== "string" ||
            kz["id"].trim().length === 0 ||
            !Array.isArray(kz["box"]) ||
            kz["box"].length !== 2 ||
            !isVec3(kz["box"][0]) ||
            !isVec3(kz["box"][1])
          ) {
            errors.push(`anchors.keepOutZones[${idx}] must have non-empty id and box: [[min3], [max3]].`);
          }
        });
      }
    }
  }

  if (raw["requirementBindings"] !== undefined) {
    if (!Array.isArray(raw["requirementBindings"])) {
      errors.push("requirementBindings must be an array.");
    } else {
      raw["requirementBindings"].forEach((rb, idx) => {
        if (
          !isRecord(rb) ||
          typeof rb["requirementId"] !== "string" ||
          rb["requirementId"].trim().length === 0 ||
          typeof rb["gateKind"] !== "string" ||
          !VALID_GATE_KINDS.has(rb["gateKind"]) ||
          typeof rb["threshold"] !== "number" ||
          !Number.isFinite(rb["threshold"])
        ) {
          errors.push(`requirementBindings[${idx}] must have requirementId, valid gateKind, and finite threshold.`);
        }
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: raw as unknown as SpaceAnchorManifest };
}

export function parseSpaceAnchorManifest(jsonText: string): SpaceAnchorManifest {
  const parsed = JSON.parse(jsonText) as unknown;
  const check = validateSpaceAnchorManifest(parsed);
  if (!check.ok) {
    throw new Error(`Invalid SpaceAnchorManifest: ${check.errors.join("; ")}`);
  }
  return check.manifest;
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function parseVec3Attr(raw: string | undefined): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((n) => Number.parseFloat(n));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

function formatVec3(v: readonly [number, number, number]): string {
  return `${Number(v[0].toFixed(6))} ${Number(v[1].toFixed(6))} ${Number(v[2].toFixed(6))}`;
}

/**
 * Composes a robot MJCF XML string with a SpaceAnchorManifest so that the
 * physics floor, gravity, static collision boxes, and root body spawn frame
 * are aligned with the anchored 3D Space.
 */
export function composeAnchoredMjcf(robotMjcfXml: string, anchor: SpaceAnchorManifest): string {
  let xml = robotMjcfXml;

  // 1. Apply gravity into <option .../>
  const gravStr = formatVec3(anchor.physicsProxy.gravity);
  const optionRe = /<option\b([^>]*?)(\/?)>/i;
  const optMatch = optionRe.exec(xml);
  if (optMatch) {
    const attrs = optMatch[1] ?? "";
    const selfClose = optMatch[2] ?? "";
    const updatedAttrs = /\bgravity\s*=/i.test(attrs)
      ? attrs.replace(/\bgravity\s*=\s*(?:"[^"]*"|'[^']*')/i, `gravity="${gravStr}"`)
      : `${attrs} gravity="${gravStr}"`;
    xml = xml.replace(optionRe, `<option${updatedAttrs}${selfClose}>`);
  } else {
    xml = xml.replace(/(<mujoco\b[^>]*>)/i, `$1\n  <option gravity="${gravStr}"/>`);
  }

  // 2. Translate the first top-level <body> inside <worldbody> by robotSpawn.pos
  const worldOpenMatch = /<worldbody\b[^>]*>/i.exec(xml);
  if (worldOpenMatch) {
    const worldContentStart = worldOpenMatch.index + worldOpenMatch[0].length;
    const afterWorld = xml.slice(worldContentStart);
    const firstBodyMatch = /<body\b([^>]*)>/i.exec(afterWorld);
    if (firstBodyMatch) {
      const attrs = firstBodyMatch[1] ?? "";
      const posMatch = /\bpos\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const basePos = parseVec3Attr(posMatch?.[1] ?? posMatch?.[2]);
      const spawn = anchor.anchors.robotSpawn.pos;
      const newPos: [number, number, number] = [
        basePos[0] + spawn[0],
        basePos[1] + spawn[1],
        basePos[2] + spawn[2],
      ];
      let nextAttrs = posMatch
        ? attrs.replace(/\bpos\s*=\s*(?:"[^"]*"|'[^']*')/i, `pos="${formatVec3(newPos)}"`)
        : `${attrs} pos="${formatVec3(newPos)}"`;

      if (anchor.anchors.robotSpawn.quat) {
        const qStr = anchor.anchors.robotSpawn.quat.map((q) => Number(q.toFixed(6))).join(" ");
        nextAttrs = /\bquat\s*=/i.test(nextAttrs)
          ? nextAttrs.replace(/\bquat\s*=\s*(?:"[^"]*"|'[^']*')/i, `quat="${qStr}"`)
          : `${nextAttrs} quat="${qStr}"`;
      }

      const absBodyStart = worldContentStart + firstBodyMatch.index;
      const absBodyEnd = absBodyStart + firstBodyMatch[0].length;
      xml = `${xml.slice(0, absBodyStart)}<body${nextAttrs}>${xml.slice(absBodyEnd)}`;
    }

    // 3. Inject floor plane + static collision boxes inside <worldbody>
    const injectedGeoms: string[] = [];
    if (!/\bname\s*=\s*["']space_floor["']/i.test(xml)) {
      const fz = Number(anchor.physicsProxy.floorZ.toFixed(6));
      injectedGeoms.push(`    <geom name="space_floor" type="plane" pos="0 0 ${fz}" size="25 25 0.1" friction="0.9 0.005 0.0001"/>`);
    }
    for (const box of anchor.physicsProxy.staticBoxes ?? []) {
      const safeId = escapeXmlAttr(`space_box_${box.id}`);
      const cx = (box.min[0] + box.max[0]) * 0.5;
      const cy = (box.min[1] + box.max[1]) * 0.5;
      const cz = (box.min[2] + box.max[2]) * 0.5;
      const hx = Math.max(0.01, Math.abs(box.max[0] - box.min[0]) * 0.5);
      const hy = Math.max(0.01, Math.abs(box.max[1] - box.min[1]) * 0.5);
      const hz = Math.max(0.01, Math.abs(box.max[2] - box.min[2]) * 0.5);
      const fr = box.friction ?? 0.9;
      injectedGeoms.push(
        `    <geom name="${safeId}" type="box" pos="${formatVec3([cx, cy, cz])}" size="${formatVec3([hx, hy, hz])}" friction="${fr} 0.005 0.0001"/>`,
      );
    }

    if (injectedGeoms.length > 0) {
      const reWorld = /<worldbody\b[^>]*>/i;
      xml = xml.replace(reWorld, (tag) => `${tag}\n    <!-- anchored-space: ${escapeXmlAttr(anchor.spaceId)} -->\n${injectedGeoms.join("\n")}`);
    }
  }

  return xml;
}
