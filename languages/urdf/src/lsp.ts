// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/urdf — Language Server Protocol (LSP) Services Integration.
 */

import { lintUrdfRobot } from "./lints/index.js";
import { parseUrdf } from "./parser/index.js";
import type { UrdfRobot } from "./types.js";

import {
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
  LspSymbolKind,
} from "@modelscript/runtime";

export { LspSymbolKind, type LspDiagnostic, type LspDocumentSymbol, type LspHover, type LspPosition, type LspRange };

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | { kind: "markdown"; value: string } | undefined;
  insertText?: string | undefined;
  insertTextFormat?: number | undefined;
}

export interface LspCodeAction {
  title: string;
  kind: string;
  diagnostics?: unknown[] | undefined;
  isPreferred?: boolean | undefined;
  edit: {
    changes: Record<string, LspTextEdit[]>;
  };
}

export interface LspInlayHint {
  position: LspPosition;
  label: string;
  kind?: 1 | 2 | undefined;
  paddingLeft?: boolean | undefined;
  paddingRight?: boolean | undefined;
  tooltip?: string | undefined;
}

/** Standard LSP semantic token legend matching @modelscript/lsp. */
export const URDF_SEMANTIC_TOKEN_TYPES = [
  "keyword", // 0
  "type", // 1
  "class", // 2
  "variable", // 3
  "parameter", // 4
  "function", // 5
  "string", // 6
  "number", // 7
  "operator", // 8
  "comment", // 9
  "namespace", // 10
  "enumMember", // 11
] as const;

export const URDF_SEMANTIC_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

const TOKEN_TYPE = {
  keyword: 0,
  type: 1,
  class: 2,
  variable: 3,
  parameter: 4,
  function: 5,
  string: 6,
  number: 7,
  operator: 8,
  comment: 9,
  namespace: 10,
  enumMember: 11,
} as const;

const TOKEN_MOD_DECLARATION = 1;

// ── Line & Offset Index ──────────────────────────────────────────────────────

class LineIndex {
  private readonly lineStarts: number[];
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  public positionAt(offset: number): LspPosition {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = this.lineStarts[mid]!;
      if (start <= clamped) {
        if (mid + 1 >= this.lineStarts.length || this.lineStarts[mid + 1]! > clamped) {
          return { line: mid, character: clamped - start };
        }
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return { line: 0, character: clamped };
  }

  public offsetAt(pos: LspPosition): number {
    const lineIdx = Math.max(0, Math.min(pos.line, this.lineStarts.length - 1));
    const lineStart = this.lineStarts[lineIdx] ?? 0;
    return Math.max(0, Math.min(lineStart + Math.max(0, pos.character), this.text.length));
  }

  public rangeFromOffsets(start: number, end: number): LspRange {
    return {
      start: this.positionAt(start),
      end: this.positionAt(end),
    };
  }
}

// ── Lightweight XML Tag / Attribute Scanner ──────────────────────────────────

interface ScannedAttr {
  name: string;
  nameStart: number;
  nameEnd: number;
  value: string;
  quoteStart: number;
  quoteEnd: number;
  valueStart: number;
  valueEnd: number;
}

interface ScannedTag {
  kind: "open" | "close" | "selfClosing";
  name: string;
  nameStart: number;
  nameEnd: number;
  start: number;
  end: number;
  attrs: ScannedAttr[];
}

interface ScannedComment {
  start: number;
  end: number;
  text: string;
}

function scanXmlTagsAndComments(content: string): { tags: ScannedTag[]; comments: ScannedComment[] } {
  const tags: ScannedTag[] = [];
  const comments: ScannedComment[] = [];
  const len = content.length;
  let i = 0;

  while (i < len) {
    if (content[i] !== "<") {
      i++;
      continue;
    }

    // Comment <!-- ... -->
    if (content.startsWith("<!--", i)) {
      const endIdx = content.indexOf("-->", i + 4);
      const end = endIdx >= 0 ? endIdx + 3 : len;
      comments.push({ start: i, end, text: content.slice(i, end) });
      i = end;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (content.startsWith("<![CDATA[", i)) {
      const endIdx = content.indexOf("]]>", i + 9);
      i = endIdx >= 0 ? endIdx + 3 : len;
      continue;
    }

    // Processing instruction <? ... ?> or <!DOCTYPE ...>
    if (content[i + 1] === "?" || content[i + 1] === "!") {
      const closeMarker = content[i + 1] === "?" ? "?>" : ">";
      const endIdx = content.indexOf(closeMarker, i + 2);
      i = endIdx >= 0 ? endIdx + closeMarker.length : len;
      continue;
    }

    const tagStart = i;
    i++; // skip '<'
    let isClose = false;
    if (i < len && content[i] === "/") {
      isClose = true;
      i++;
    }

    while (i < len && /\s/.test(content[i]!)) i++;
    const nameStart = i;
    while (i < len && /[A-Za-z0-9_.:-]/.test(content[i]!)) i++;
    const nameEnd = i;
    const tagName = content.slice(nameStart, nameEnd);
    if (!tagName) {
      i = tagStart + 1;
      continue;
    }

    const attrs: ScannedAttr[] = [];
    let isSelfClosing = false;

    while (i < len) {
      while (i < len && /\s/.test(content[i]!)) i++;
      if (i >= len) break;
      if (content[i] === ">") {
        i++;
        break;
      }
      if (content[i] === "/" && content[i + 1] === ">") {
        isSelfClosing = true;
        i += 2;
        break;
      }

      const attrNameStart = i;
      while (i < len && /[A-Za-z0-9_.:-]/.test(content[i]!)) i++;
      const attrNameEnd = i;
      const attrName = content.slice(attrNameStart, attrNameEnd);
      if (!attrName) {
        i++;
        continue;
      }

      while (i < len && /\s/.test(content[i]!)) i++;
      if (content[i] !== "=") continue;
      i++; // skip '='
      while (i < len && /\s/.test(content[i]!)) i++;

      const quote = content[i];
      if (quote === '"' || quote === "'") {
        const quoteStart = i;
        const valueStart = i + 1;
        i++;
        while (i < len && content[i] !== quote) i++;
        const valueEnd = i;
        if (i < len && content[i] === quote) i++;
        const quoteEnd = i;
        attrs.push({
          name: attrName,
          nameStart: attrNameStart,
          nameEnd: attrNameEnd,
          value: content.slice(valueStart, valueEnd),
          quoteStart,
          quoteEnd,
          valueStart,
          valueEnd,
        });
      }
    }

    tags.push({
      kind: isClose ? "close" : isSelfClosing ? "selfClosing" : "open",
      name: tagName,
      nameStart,
      nameEnd,
      start: tagStart,
      end: i,
      attrs,
    });
  }

  return { tags, comments };
}

function getScannedAttr(tag: ScannedTag, attrName: string): ScannedAttr | undefined {
  const lower = attrName.toLowerCase();
  return tag.attrs.find((a) => a.name.toLowerCase() === lower);
}

function collectLinkAndJointNames(content: string): { links: string[]; joints: string[] } {
  const linkSet = new Set<string>();
  const jointSet = new Set<string>();

  try {
    const robot = parseUrdf(content);
    for (const name of robot.links.keys()) linkSet.add(name);
    for (const name of robot.joints.keys()) jointSet.add(name);
  } catch {
    // Fallback to scanner below for partially edited XML
  }

  const { tags } = scanXmlTagsAndComments(content);
  for (const tag of tags) {
    if (tag.kind === "close") continue;
    const lower = tag.name.toLowerCase();
    const nameAttr = getScannedAttr(tag, "name");
    if (lower === "link" && nameAttr?.value) {
      linkSet.add(nameAttr.value);
    } else if (lower === "joint" && nameAttr?.value) {
      jointSet.add(nameAttr.value);
    }
  }

  return { links: Array.from(linkSet), joints: Array.from(jointSet) };
}

function findLineAndCol(text: string, searchPattern: string): LspRange {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      let lineEnd = i;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) {
        lineEnd--;
      }
      const lineStr = text.slice(lineStart, lineEnd);
      const match = lineStr.indexOf(searchPattern);
      if (match >= 0) {
        return {
          start: { line, character: match },
          end: { line, character: match + searchPattern.length },
        };
      }
      line++;
      lineStart = i + 1;
    }
  }
  const lastLine = text.slice(lineStart);
  const match = lastLine.indexOf(searchPattern);
  if (match >= 0) {
    return {
      start: { line, character: match },
      end: { line, character: match + searchPattern.length },
    };
  }
  return {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 1 },
  };
}

// ── Diagnostics, Symbols & Hover ─────────────────────────────────────────────

/**
 * Validates URDF/SDF XML document and returns diagnostics with M7501-M7514 codes.
 */
export function validateUrdf(content: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  let robot: UrdfRobot;
  try {
    robot = parseUrdf(content, "robot", cstTree);
  } catch (err: unknown) {
    return [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 1 },
        },
        severity: 1,
        code: "M7500",
        source: "urdf-parser",
        message: `XML Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  const rawDiags = lintUrdfRobot(robot);
  return rawDiags.map((d) => {
    let sev: 1 | 2 | 3 | 4 = 1;
    if (d.severity === "warning") sev = 2;
    else if (d.severity === "info") sev = 3;

    return {
      range: {
        start: {
          line: Math.max(0, d.range.startLine - 1),
          character: Math.max(0, d.range.startColumn - 1),
        },
        end: {
          line: Math.max(0, d.range.endLine - 1),
          character: Math.max(0, d.range.endColumn - 1),
        },
      },
      severity: sev,
      code: d.code,
      source: "urdf-linter",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical DocumentSymbols from a URDF robot model.
 */
export function getUrdfDocumentSymbols(content: string): LspDocumentSymbol[] {
  let robot: UrdfRobot;
  try {
    robot = parseUrdf(content);
  } catch {
    return [];
  }

  const symbols: LspDocumentSymbol[] = [];

  // Links
  for (const link of robot.links.values()) {
    const range = findLineAndCol(content, `<link name="${link.name}"`);
    const mass = link.inertial?.mass ?? 0;
    const detail = link.inertial
      ? `mass: ${mass} kg, I=[${link.inertial.ixx}, ${link.inertial.iyy}, ${link.inertial.izz}]`
      : "Visual/Collision Link";

    symbols.push({
      name: `Link: ${link.name}`,
      detail,
      kind: LspSymbolKind.Class,
      range,
      selectionRange: range,
    });
  }

  // Joints
  for (const joint of robot.joints.values()) {
    const range = findLineAndCol(content, `<joint name="${joint.name}"`);
    symbols.push({
      name: `Joint: ${joint.name}`,
      detail: `${joint.type} [${joint.parentLink} -> ${joint.childLink}]`,
      kind: LspSymbolKind.Interface,
      range,
      selectionRange: range,
    });
  }

  return symbols;
}

/**
 * Returns contextual Markdown hover documentation for the token under cursor.
 */
export function getUrdfHover(content: string, offset: number): LspHover | null {
  let robot: UrdfRobot;
  try {
    robot = parseUrdf(content);
  } catch {
    return null;
  }

  const token = extractTokenAtOffset(content, offset);
  if (!token) return null;

  // 1. Link hover
  if (robot.links.has(token)) {
    const link = robot.links.get(token)!;
    const mass = link.inertial?.mass ?? 0;
    return {
      contents: {
        kind: "markdown",
        value: `### ROS URDF Link: \`${link.name}\`
- **Mass**: \`${mass} kg\`
- **Inertia**:
  - $I_{xx} = ${link.inertial?.ixx ?? 0}$
  - $I_{yy} = ${link.inertial?.iyy ?? 0}$
  - $I_{zz} = ${link.inertial?.izz ?? 0}$
- **Visual Elements**: \`${link.visuals.length}\`
- **Collision Elements**: \`${link.collisions.length}\`
`,
      },
    };
  }

  // 2. Joint hover
  if (robot.joints.has(token)) {
    const joint = robot.joints.get(token)!;
    return {
      contents: {
        kind: "markdown",
        value: `### ROS URDF Joint: \`${joint.name}\`
- **Type**: \`${joint.type}\`
- **Parent Link**: \`${joint.parentLink}\`
- **Child Link**: \`${joint.childLink}\`
- **Axis**: \`[${joint.axis.x}, ${joint.axis.y}, ${joint.axis.z}]\`
- **Effort Limit**: \`${joint.limits?.effort ?? "unbounded"} N*m\`
- **Velocity Limit**: \`${joint.limits?.velocity ?? "unbounded"} rad/s\`
- **Range Limits**: \`[${joint.limits?.lower ?? "-inf"}, ${joint.limits?.upper ?? "+inf"}]\`
`,
      },
    };
  }

  return null;
}

function extractTokenAtOffset(content: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, content.length));
  function isIdentifierChar(ch: number): boolean {
    return (
      (ch >= 48 && ch <= 57) || // 0-9
      (ch >= 65 && ch <= 90) || // A-Z
      (ch >= 97 && ch <= 122) || // a-z
      ch === 95 || // _
      ch === 47 || // /
      ch === 46 || // .
      ch === 58 || // :
      ch === 45 // -
    );
  }

  let start = clamped;
  let end = clamped;
  while (start > 0 && isIdentifierChar(content.charCodeAt(start - 1))) {
    start--;
  }
  while (end < content.length && isIdentifierChar(content.charCodeAt(end))) {
    end++;
  }
  return content.slice(start, end).trim();
}

// ── Completions ──────────────────────────────────────────────────────────────

const URDF_TAG_COMPLETIONS: ReadonlyArray<{
  tag: string;
  detail: string;
  documentation: string;
  snippet: string;
}> = [
  {
    tag: "robot",
    detail: "URDF root robot element",
    documentation: "Top-level container defining links, joints, and materials of a robot model.",
    snippet: 'robot name="$1">\n  $0\n</robot>',
  },
  {
    tag: "link",
    detail: "Rigid body link element",
    documentation: "Describes a rigid body with inertial, visual, and collision properties.",
    snippet: 'link name="$1">\n  $0\n</link>',
  },
  {
    tag: "joint",
    detail: "Kinematic joint connecting parent and child links",
    documentation:
      "Connects two links with specified kinematics (revolute, continuous, prismatic, fixed, floating, planar).",
    snippet:
      'joint name="$1" type="${2|revolute,continuous,prismatic,fixed,floating,planar|}">\n  <parent link="$3"/>\n  <child link="$4"/>\n</joint>',
  },
  {
    tag: "inertial",
    detail: "Link mass & inertia specification",
    documentation: "Specifies the center of mass origin, mass value, and 3x3 rotational inertia tensor.",
    snippet:
      'inertial>\n  <origin xyz="0 0 0" rpy="0 0 0"/>\n  <mass value="1.0"/>\n  <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.01"/>\n</inertial>',
  },
  {
    tag: "visual",
    detail: "Visual geometry & material of a link",
    documentation: "Specifies the visual appearance (geometry, origin, material) of a link.",
    snippet: 'visual>\n  <origin xyz="0 0 0" rpy="0 0 0"/>\n  <geometry>\n    $0\n  </geometry>\n</visual>',
  },
  {
    tag: "collision",
    detail: "Collision envelope of a link",
    documentation: "Specifies the collision geometry and origin used for contact and obstacle detection.",
    snippet: 'collision>\n  <origin xyz="0 0 0" rpy="0 0 0"/>\n  <geometry>\n    $0\n  </geometry>\n</collision>',
  },
  {
    tag: "geometry",
    detail: "Geometric primitive or mesh container",
    documentation: "Contains a geometric shape: <box>, <cylinder>, <sphere>, or <mesh>.",
    snippet: "geometry>\n  $0\n</geometry>",
  },
  {
    tag: "origin",
    detail: "SE(3) reference frame transform (xyz, rpy)",
    documentation: "Specifies translation `xyz` [m] and fixed-axis Euler angles `rpy` [rad].",
    snippet: 'origin xyz="${1:0 0 0}" rpy="${2:0 0 0}"/>',
  },
  {
    tag: "limit",
    detail: "Joint range, effort, and velocity limits",
    documentation: "Required for revolute and prismatic joints: `lower`, `upper`, `effort`, `velocity`.",
    snippet: 'limit lower="${1:-3.14159}" upper="${2:3.14159}" effort="${3:100.0}" velocity="${4:10.0}"/>',
  },
  {
    tag: "axis",
    detail: "Joint rotation or translation axis",
    documentation: "Unit vector `xyz` defining the joint axis in the joint frame.",
    snippet: 'axis xyz="${1:0 0 1}"/>',
  },
  {
    tag: "dynamics",
    detail: "Joint damping and static friction",
    documentation: "Specifies physical viscous `damping` and Coulomb `friction` parameters.",
    snippet: 'dynamics damping="${1:0.1}" friction="${2:0.0}"/>',
  },
  {
    tag: "mimic",
    detail: "Coupled mimic joint constraint",
    documentation: "Couples this joint's motion to another joint: `q = multiplier * q_ref + offset`.",
    snippet: 'mimic joint="$1" multiplier="${2:1.0}" offset="${3:0.0}"/>',
  },
  {
    tag: "parent",
    detail: "Joint parent link reference",
    documentation: "References the parent link name in the kinematic tree.",
    snippet: 'parent link="$1"/>',
  },
  {
    tag: "child",
    detail: "Joint child link reference",
    documentation: "References the child link name in the kinematic tree.",
    snippet: 'child link="$1"/>',
  },
  {
    tag: "mass",
    detail: "Link mass in kilograms",
    documentation: "Specifies positive mass `value` [kg] inside `<inertial>`.",
    snippet: 'mass value="${1:1.0}"/>',
  },
  {
    tag: "inertia",
    detail: "3x3 symmetric rotational inertia tensor",
    documentation: "Specifies `ixx`, `ixy`, `ixz`, `iyy`, `iyz`, `izz` [kg*m^2] about center of mass.",
    snippet: 'inertia ixx="${1:0.01}" ixy="0" ixz="0" iyy="${2:0.01}" iyz="0" izz="${3:0.01}"/>',
  },
  {
    tag: "box",
    detail: "Box primitive geometry",
    documentation: 'Rectangular box with dimensions `size="x y z"` [m].',
    snippet: 'box size="${1:0.1 0.1 0.1}"/>',
  },
  {
    tag: "cylinder",
    detail: "Cylinder primitive geometry",
    documentation: "Cylinder aligned with Z-axis with `radius` and `length` [m].",
    snippet: 'cylinder radius="${1:0.05}" length="${2:0.2}"/>',
  },
  {
    tag: "sphere",
    detail: "Sphere primitive geometry",
    documentation: "Sphere with `radius` [m].",
    snippet: 'sphere radius="${1:0.05}"/>',
  },
  {
    tag: "mesh",
    detail: "External 3D mesh geometry",
    documentation: "Loads an external mesh (`package://` or relative path) with optional `scale`.",
    snippet: 'mesh filename="$1" scale="1 1 1"/>',
  },
  {
    tag: "material",
    detail: "Visual material appearance",
    documentation: "Defines or references a named material with `<color>` or `<texture>`.",
    snippet: 'material name="$1">\n  <color rgba="0.7 0.7 0.7 1.0"/>\n</material>',
  },
  {
    tag: "color",
    detail: "RGBA material color",
    documentation: "Specifies normalized RGBA components in `[0, 1]`.",
    snippet: 'color rgba="${1:0.5 0.5 0.5 1.0}"/>',
  },
  {
    tag: "xacro:property",
    detail: "Xacro named constant property",
    documentation: "Defines a reusable Xacro property referenced via `${name}`.",
    snippet: 'xacro:property name="$1" value="$2"/>',
  },
  {
    tag: "xacro:arg",
    detail: "Xacro command-line/substitution argument",
    documentation: "Defines a Xacro argument referenced via `$(arg name)`.",
    snippet: 'xacro:arg name="$1" default="$2"/>',
  },
  {
    tag: "xacro:macro",
    detail: "Xacro reusable XML macro",
    documentation: "Defines a parameterized XML macro invoked as `<xacro:name .../>`.",
    snippet: 'xacro:macro name="$1" params="$2">\n  $0\n</xacro:macro>',
  },
  {
    tag: "xacro:if",
    detail: "Xacro conditional inclusion block",
    documentation: "Includes child elements when `value` evaluates to truthy.",
    snippet: 'xacro:if value="$1">\n  $0\n</xacro:if>',
  },
  {
    tag: "xacro:unless",
    detail: "Xacro negated conditional inclusion block",
    documentation: "Includes child elements when `value` evaluates to falsy.",
    snippet: 'xacro:unless value="$1">\n  $0\n</xacro:unless>',
  },
  {
    tag: "xacro:include",
    detail: "Xacro external file inclusion",
    documentation: "Includes another Xacro/URDF XML file by `filename`.",
    snippet: 'xacro:include filename="$1"/>',
  },
];

const JOINT_TYPE_COMPLETIONS: ReadonlyArray<{ type: string; detail: string; documentation: string }> = [
  {
    type: "revolute",
    detail: "URDF Joint Type (1-DOF rotational, bounded)",
    documentation: "Hinge joint rotating about `axis` with mandatory `<limit>` lower/upper bounds.",
  },
  {
    type: "continuous",
    detail: "URDF Joint Type (1-DOF rotational, unbounded)",
    documentation: "Continuous hinge joint rotating about `axis` with no upper/lower angle limits.",
  },
  {
    type: "prismatic",
    detail: "URDF Joint Type (1-DOF translational, bounded)",
    documentation: "Sliding linear joint translating along `axis` with mandatory `<limit>` bounds.",
  },
  {
    type: "fixed",
    detail: "URDF Joint Type (0-DOF rigid connection)",
    documentation: "Rigidly attaches child link to parent link with no degrees of freedom.",
  },
  {
    type: "floating",
    detail: "URDF Joint Type (6-DOF free motion)",
    documentation: "Unconstrained 6-DOF joint allowing arbitrary 3D translation and rotation.",
  },
  {
    type: "planar",
    detail: "URDF Joint Type (2-DOF planar motion)",
    documentation: "Allows motion in the plane perpendicular to the joint `axis`.",
  },
];

const TAG_ATTRIBUTE_MAP: Readonly<Record<string, ReadonlyArray<{ name: string; detail: string }>>> = {
  robot: [
    { name: "name", detail: "Robot identifier" },
    { name: "xmlns:xacro", detail: "ROS Xacro XML namespace" },
  ],
  link: [{ name: "name", detail: "Unique link name" }],
  joint: [
    { name: "name", detail: "Unique joint name" },
    { name: "type", detail: "Joint type (revolute|continuous|prismatic|fixed|floating|planar)" },
  ],
  parent: [{ name: "link", detail: "Parent link name" }],
  child: [{ name: "link", detail: "Child link name" }],
  origin: [
    { name: "xyz", detail: "Translation vector [m]" },
    { name: "rpy", detail: "Roll-pitch-yaw Euler angles [rad]" },
  ],
  axis: [{ name: "xyz", detail: "Joint unit axis vector" }],
  limit: [
    { name: "lower", detail: "Lower joint position limit [rad or m]" },
    { name: "upper", detail: "Upper joint position limit [rad or m]" },
    { name: "effort", detail: "Maximum joint effort [N*m or N]" },
    { name: "velocity", detail: "Maximum joint velocity [rad/s or m/s]" },
  ],
  dynamics: [
    { name: "damping", detail: "Viscous damping coefficient" },
    { name: "friction", detail: "Static Coulomb friction" },
  ],
  mimic: [
    { name: "joint", detail: "Target joint name to mimic" },
    { name: "multiplier", detail: "Gear ratio multiplier (default 1)" },
    { name: "offset", detail: "Constant position offset (default 0)" },
  ],
  mass: [{ name: "value", detail: "Link mass [kg]" }],
  inertia: [
    { name: "ixx", detail: "Moment of inertia Ixx [kg*m^2]" },
    { name: "ixy", detail: "Product of inertia Ixy [kg*m^2]" },
    { name: "ixz", detail: "Product of inertia Ixz [kg*m^2]" },
    { name: "iyy", detail: "Moment of inertia Iyy [kg*m^2]" },
    { name: "iyz", detail: "Product of inertia Iyz [kg*m^2]" },
    { name: "izz", detail: "Moment of inertia Izz [kg*m^2]" },
  ],
  box: [{ name: "size", detail: "Box dimensions 'x y z' [m]" }],
  cylinder: [
    { name: "radius", detail: "Cylinder radius [m]" },
    { name: "length", detail: "Cylinder length [m]" },
  ],
  sphere: [{ name: "radius", detail: "Sphere radius [m]" }],
  mesh: [
    { name: "filename", detail: "Mesh URI or relative path" },
    { name: "scale", detail: "Mesh scale vector 'sx sy sz'" },
  ],
};

/**
 * Returns context-aware LSP completions for URDF/Xacro documents:
 * - Existing link names inside `link="..."`
 * - Existing joint names inside `joint="..."`
 * - Joint types (`revolute|continuous|prismatic|fixed|floating|planar`) inside `type="..."`
 * - Tag attributes inside an open tag
 * - URDF/Xacro XML tags in element position
 */
export function getUrdfCompletions(content: string, offset: number): LspCompletionItem[] {
  const clamped = Math.max(0, Math.min(offset, content.length));
  const before = content.slice(0, clamped);

  const lastOpenAngle = before.lastIndexOf("<");
  const lastCloseAngle = before.lastIndexOf(">");
  const insideTag = lastOpenAngle > lastCloseAngle;

  if (insideTag) {
    const tagPrefix = before.slice(lastOpenAngle);

    // 1. Inside an attribute value: attr="prefix or attr='prefix
    const attrValMatch = tagPrefix.match(/\b([A-Za-z_][\w:.-]*)\s*=\s*(["'])([^"']*)$/);
    if (attrValMatch) {
      const attrName = attrValMatch[1]!.toLowerCase();
      const typedPrefix = attrValMatch[3] ?? "";
      const lowerPrefix = typedPrefix.toLowerCase();

      if (attrName === "link") {
        const { links } = collectLinkAndJointNames(content);
        const filtered = lowerPrefix ? links.filter((l) => l.toLowerCase().startsWith(lowerPrefix)) : links;
        const list = filtered.length > 0 ? filtered : links;
        return list.map((linkName) => ({
          label: linkName,
          kind: 7, // Class
          detail: "URDF Link",
          insertText: linkName,
        }));
      }

      if (attrName === "joint") {
        const { joints } = collectLinkAndJointNames(content);
        const filtered = lowerPrefix ? joints.filter((j) => j.toLowerCase().startsWith(lowerPrefix)) : joints;
        const list = filtered.length > 0 ? filtered : joints;
        return list.map((jointName) => ({
          label: jointName,
          kind: 8, // Interface
          detail: "URDF Joint",
          insertText: jointName,
        }));
      }

      if (attrName === "type") {
        const filtered = lowerPrefix
          ? JOINT_TYPE_COMPLETIONS.filter((jt) => jt.type.startsWith(lowerPrefix))
          : JOINT_TYPE_COMPLETIONS;
        const list = filtered.length > 0 ? filtered : JOINT_TYPE_COMPLETIONS;
        return list.map((jt) => ({
          label: jt.type,
          kind: 20, // EnumMember
          detail: jt.detail,
          documentation: jt.documentation,
          insertText: jt.type,
        }));
      }

      return [];
    }

    // 2. Typing a tag name immediately after '<'
    const tagNameMatch = tagPrefix.match(/^<\s*([A-Za-z_][\w:.-]*)?$/);
    if (tagNameMatch) {
      const typedPrefix = (tagNameMatch[1] ?? "").toLowerCase();
      const filtered = typedPrefix
        ? URDF_TAG_COMPLETIONS.filter((t) => t.tag.toLowerCase().startsWith(typedPrefix))
        : URDF_TAG_COMPLETIONS;
      const list = filtered.length > 0 ? filtered : URDF_TAG_COMPLETIONS;
      return list.map((t) => ({
        label: t.tag,
        kind: 14, // Keyword
        detail: t.detail,
        documentation: t.documentation,
        insertText: t.snippet,
        insertTextFormat: 2, // Snippet
      }));
    }

    // 3. Inside an open tag after the tag name -> suggest attributes
    const openTagMatch = tagPrefix.match(/^<\s*([A-Za-z_][\w:.-]*)\s+/);
    if (openTagMatch) {
      const tagName = openTagMatch[1]!.toLowerCase();
      const attrDefs = TAG_ATTRIBUTE_MAP[tagName] ?? [];
      return attrDefs.map((a) => ({
        label: a.name,
        kind: 10, // Property
        detail: a.detail,
        insertText: `${a.name}="$1"`,
        insertTextFormat: 2,
      }));
    }
  }

  // Default: element position outside of tags -> suggest all URDF XML tags
  return URDF_TAG_COMPLETIONS.map((t) => ({
    label: t.tag,
    kind: 14, // Keyword
    detail: t.detail,
    documentation: t.documentation,
    insertText: `<${t.snippet}`,
    insertTextFormat: 2,
  }));
}

// ── Go-to-Definition & Find References ───────────────────────────────────────

interface SymbolOccurrences {
  linkDecls: Map<string, { start: number; end: number }>;
  jointDecls: Map<string, { start: number; end: number }>;
  linkRefs: Array<{ name: string; start: number; end: number }>;
  jointRefs: Array<{ name: string; start: number; end: number }>;
}

function indexUrdfSymbolOccurrences(content: string): SymbolOccurrences {
  const { tags } = scanXmlTagsAndComments(content);
  const linkDecls = new Map<string, { start: number; end: number }>();
  const jointDecls = new Map<string, { start: number; end: number }>();
  const linkRefs: Array<{ name: string; start: number; end: number }> = [];
  const jointRefs: Array<{ name: string; start: number; end: number }> = [];

  for (const tag of tags) {
    if (tag.kind === "close") continue;
    const lower = tag.name.toLowerCase();

    if (lower === "link") {
      const nameAttr = getScannedAttr(tag, "name");
      if (nameAttr?.value) {
        if (!linkDecls.has(nameAttr.value)) {
          linkDecls.set(nameAttr.value, { start: nameAttr.valueStart, end: nameAttr.valueEnd });
        }
        linkRefs.push({ name: nameAttr.value, start: nameAttr.valueStart, end: nameAttr.valueEnd });
      }
    } else if (lower === "parent" || lower === "child") {
      const linkAttr = getScannedAttr(tag, "link");
      if (linkAttr?.value) {
        linkRefs.push({ name: linkAttr.value, start: linkAttr.valueStart, end: linkAttr.valueEnd });
      }
    } else if (lower === "joint") {
      const nameAttr = getScannedAttr(tag, "name");
      if (nameAttr?.value) {
        if (!jointDecls.has(nameAttr.value)) {
          jointDecls.set(nameAttr.value, { start: nameAttr.valueStart, end: nameAttr.valueEnd });
        }
        jointRefs.push({ name: nameAttr.value, start: nameAttr.valueStart, end: nameAttr.valueEnd });
      }
    } else if (lower === "mimic") {
      const jointAttr = getScannedAttr(tag, "joint");
      if (jointAttr?.value) {
        jointRefs.push({ name: jointAttr.value, start: jointAttr.valueStart, end: jointAttr.valueEnd });
      }
    }
  }

  return { linkDecls, jointDecls, linkRefs, jointRefs };
}

function resolveTargetAtOffset(
  content: string,
  offset: number,
  occ: SymbolOccurrences,
): { kind: "link" | "joint"; name: string } | null {
  const clamped = Math.max(0, Math.min(offset, content.length));

  // Direct hit on a scanned link reference/declaration
  for (const ref of occ.linkRefs) {
    if (clamped >= ref.start && clamped <= ref.end) {
      return { kind: "link", name: ref.name };
    }
  }

  // Direct hit on a scanned joint reference/declaration
  for (const ref of occ.jointRefs) {
    if (clamped >= ref.start && clamped <= ref.end) {
      return { kind: "joint", name: ref.name };
    }
  }

  // Fallback: check identifier token under cursor
  const token = extractTokenAtOffset(content, clamped);
  if (!token) return null;
  if (occ.linkDecls.has(token)) return { kind: "link", name: token };
  if (occ.jointDecls.has(token)) return { kind: "joint", name: token };
  return null;
}

/**
 * Resolves Go-to-Definition from `<parent link="X"/>`, `<child link="X"/>`,
 * or `<mimic joint="J"/>` to the corresponding `<link name="X">` or `<joint name="J">` declaration.
 */
export function getUrdfDefinition(content: string, offset: number, uri = "file:///robot.urdf"): LspLocation | null {
  const occ = indexUrdfSymbolOccurrences(content);
  const target = resolveTargetAtOffset(content, offset, occ);
  if (!target) return null;

  const decl = target.kind === "link" ? occ.linkDecls.get(target.name) : occ.jointDecls.get(target.name);
  if (!decl) return null;

  const lineIndex = new LineIndex(content);
  return {
    uri,
    range: lineIndex.rangeFromOffsets(decl.start, decl.end),
  };
}

/**
 * Finds all references (declarations and usages) to the URDF link or joint name under cursor.
 */
export function getUrdfReferences(content: string, offset: number, uri = "file:///robot.urdf"): LspLocation[] {
  const occ = indexUrdfSymbolOccurrences(content);
  const target = resolveTargetAtOffset(content, offset, occ);
  if (!target) return [];

  const lineIndex = new LineIndex(content);
  const list = target.kind === "link" ? occ.linkRefs : occ.jointRefs;
  return list
    .filter((r) => r.name === target.name)
    .sort((a, b) => a.start - b.start)
    .map((r) => ({
      uri,
      range: lineIndex.rangeFromOffsets(r.start, r.end),
    }));
}

// ── Document Formatter ───────────────────────────────────────────────────────

type XmlFormatToken =
  | { type: "pi"; raw: string }
  | { type: "comment"; raw: string }
  | { type: "cdata"; raw: string }
  | { type: "open"; name: string; attrs: string }
  | { type: "selfClosing"; name: string; attrs: string }
  | { type: "close"; name: string }
  | { type: "text"; raw: string };

function normalizeAttrsString(attrSection: string): string {
  const parts: string[] = [];
  const len = attrSection.length;
  let i = 0;
  while (i < len) {
    while (i < len && /\s/.test(attrSection[i]!)) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=]/.test(attrSection[i]!)) i++;
    const name = attrSection.slice(nameStart, i);
    while (i < len && /\s/.test(attrSection[i]!)) i++;

    if (attrSection[i] === "=") {
      i++;
      while (i < len && /\s/.test(attrSection[i]!)) i++;
      const quote = attrSection[i];
      if (quote === '"' || quote === "'") {
        const valStart = i;
        i++;
        while (i < len && attrSection[i] !== quote) i++;
        if (i < len && attrSection[i] === quote) i++;
        parts.push(`${name}=${attrSection.slice(valStart, i)}`);
      } else {
        const valStart = i;
        while (i < len && !/\s/.test(attrSection[i]!)) i++;
        parts.push(`${name}="${attrSection.slice(valStart, i)}"`);
      }
    } else if (name) {
      parts.push(name);
    }
  }
  return parts.join(" ");
}

function tokenizeXmlForFormat(content: string): XmlFormatToken[] {
  const tokens: XmlFormatToken[] = [];
  const len = content.length;
  let i = 0;

  while (i < len) {
    if (content[i] !== "<") {
      const textStart = i;
      while (i < len && content[i] !== "<") i++;
      const raw = content.slice(textStart, i).trim();
      if (raw.length > 0) {
        tokens.push({ type: "text", raw });
      }
      continue;
    }

    if (content.startsWith("<!--", i)) {
      const endIdx = content.indexOf("-->", i + 4);
      const end = endIdx >= 0 ? endIdx + 3 : len;
      tokens.push({ type: "comment", raw: content.slice(i, end) });
      i = end;
      continue;
    }

    if (content.startsWith("<![CDATA[", i)) {
      const endIdx = content.indexOf("]]>", i + 9);
      const end = endIdx >= 0 ? endIdx + 3 : len;
      tokens.push({ type: "cdata", raw: content.slice(i, end) });
      i = end;
      continue;
    }

    if (content.startsWith("<?", i)) {
      const endIdx = content.indexOf("?>", i + 2);
      const end = endIdx >= 0 ? endIdx + 2 : len;
      tokens.push({ type: "pi", raw: content.slice(i, end) });
      i = end;
      continue;
    }

    if (content.startsWith("<!", i)) {
      const endIdx = content.indexOf(">", i + 2);
      const end = endIdx >= 0 ? endIdx + 1 : len;
      tokens.push({ type: "pi", raw: content.slice(i, end) });
      i = end;
      continue;
    }

    // Regular open/close/self-closing tag (respecting quotes)
    const tagStart = i;
    i++; // skip '<'
    let inQuote: string | null = null;
    while (i < len) {
      const ch = content[i]!;
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else {
        if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === ">") {
          i++;
          break;
        }
      }
      i++;
    }

    const rawTag = content.slice(tagStart, i);
    if (rawTag.startsWith("</")) {
      const name = rawTag.slice(2, -1).trim();
      tokens.push({ type: "close", name });
    } else {
      const selfClosing = rawTag.endsWith("/>");
      const inner = rawTag.slice(1, selfClosing ? -2 : -1).trim();
      const firstWs = inner.search(/\s/);
      const name = firstWs >= 0 ? inner.slice(0, firstWs) : inner;
      const attrs = firstWs >= 0 ? normalizeAttrsString(inner.slice(firstWs + 1)) : "";
      tokens.push({
        type: selfClosing ? "selfClosing" : "open",
        name,
        attrs,
      });
    }
  }

  return tokens;
}

/**
 * Formats a URDF/Xacro XML document with clean 2-space indentation while preserving
 * comments, XML declarations, processing instructions, and all attributes.
 */
export function formatUrdfDocument(content: string): string {
  const tokens = tokenizeXmlForFormat(content);
  if (tokens.length === 0) return content.trim();

  const lines: string[] = [];
  let depth = 0;
  const indentOf = (d: number) => "  ".repeat(Math.max(0, d));

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok.type === "pi" || tok.type === "cdata") {
      lines.push(`${indentOf(depth)}${tok.raw}`);
      continue;
    }

    if (tok.type === "comment") {
      // Preserve comment contents with clean leading indentation
      const commentLines = tok.raw.split(/\r?\n/);
      if (commentLines.length === 1) {
        lines.push(`${indentOf(depth)}${tok.raw.trim()}`);
      } else {
        for (let cl = 0; cl < commentLines.length; cl++) {
          const trimmed = commentLines[cl]!.trim();
          lines.push(cl === 0 ? `${indentOf(depth)}${trimmed}` : `${indentOf(depth)} ${trimmed}`);
        }
      }
      continue;
    }

    if (tok.type === "selfClosing") {
      const attrPart = tok.attrs ? ` ${tok.attrs}` : "";
      lines.push(`${indentOf(depth)}<${tok.name}${attrPart}/>`);
      continue;
    }

    if (tok.type === "open") {
      const attrPart = tok.attrs ? ` ${tok.attrs}` : "";
      const next = tokens[i + 1];
      const next2 = tokens[i + 2];

      // Compact empty element <tag ...></tag> on one line
      if (next && next.type === "close" && next.name === tok.name) {
        lines.push(`${indentOf(depth)}<${tok.name}${attrPart}></${tok.name}>`);
        i += 1;
        continue;
      }

      // Compact inline text element <tag ...>text</tag> on one line
      if (next && next.type === "text" && next2 && next2.type === "close" && next2.name === tok.name) {
        lines.push(`${indentOf(depth)}<${tok.name}${attrPart}>${next.raw}</${tok.name}>`);
        i += 2;
        continue;
      }

      lines.push(`${indentOf(depth)}<${tok.name}${attrPart}>`);
      depth++;
      continue;
    }

    if (tok.type === "close") {
      depth = Math.max(0, depth - 1);
      lines.push(`${indentOf(depth)}</${tok.name}>`);
      continue;
    }

    if (tok.type === "text") {
      lines.push(`${indentOf(depth)}${tok.raw}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

// ── Code Actions (Quickfixes) ────────────────────────────────────────────────

function findChildTagInElementBlock(
  tags: ScannedTag[],
  parentTagName: string,
  parentNameValue: string | undefined,
  childTagName: string,
  diagOffset?: number,
): ScannedTag | undefined {
  const lowerParent = parentTagName.toLowerCase();
  const lowerChild = childTagName.toLowerCase();

  // First try exact match by parent name (e.g. <joint name="J"> ... <axis .../> ... </joint>)
  if (parentNameValue) {
    let inTargetParent = false;
    for (const tag of tags) {
      const lower = tag.name.toLowerCase();
      if (tag.kind !== "close" && lower === lowerParent) {
        const nameAttr = getScannedAttr(tag, "name");
        inTargetParent = nameAttr?.value === parentNameValue;
        continue;
      }
      if (tag.kind === "close" && lower === lowerParent) {
        inTargetParent = false;
        continue;
      }
      if (inTargetParent && tag.kind !== "close" && lower === lowerChild) {
        return tag;
      }
    }
  }

  // Fallback: match by diagnostic offset overlap or proximity
  if (diagOffset !== undefined) {
    const exact = tags.find(
      (t) => t.kind !== "close" && t.name.toLowerCase() === lowerChild && diagOffset >= t.start && diagOffset <= t.end,
    );
    if (exact) return exact;

    // Nearest child tag
    let best: ScannedTag | undefined;
    let bestDist = Infinity;
    for (const t of tags) {
      if (t.kind !== "close" && t.name.toLowerCase() === lowerChild) {
        const dist = Math.abs(t.start - diagOffset);
        if (dist < bestDist) {
          bestDist = dist;
          best = t;
        }
      }
    }
    return best;
  }

  return tags.find((t) => t.kind !== "close" && t.name.toLowerCase() === lowerChild);
}

/**
 * Generates LSP Quick Fix Code Actions for URDF diagnostics:
 * - Zero-norm joint axis (`M7507`) -> replaces axis with `xyz="0 0 1"`
 * - Invalid / triangle-inequality inertia tensor (`M7503` / `M7510`) -> replaces `<inertia .../>` with positive diagonal defaults
 */
export function getUrdfCodeActions(
  content: string,
  diagnostics: readonly (LspDiagnostic | Record<string, unknown>)[],
  uri = "file:///robot.urdf",
): LspCodeAction[] {
  const actions: LspCodeAction[] = [];
  if (!diagnostics || diagnostics.length === 0) return actions;

  const { tags } = scanXmlTagsAndComments(content);
  const lineIndex = new LineIndex(content);
  const seenEdits = new Set<string>();

  for (const rawDiag of diagnostics) {
    const code = String((rawDiag as { code?: unknown }).code ?? "");
    const message = String((rawDiag as { message?: unknown }).message ?? "");
    const diagRange = (rawDiag as { range?: LspRange }).range;
    const diagOffset = diagRange ? lineIndex.offsetAt(diagRange.start) : undefined;

    // 1. Zero-norm joint axis (M7507) -> xyz="0 0 1"
    if (code === "M7507" || /zero[- ]norm.*axis/i.test(message)) {
      const jointMatch = message.match(/Joint\s+'([^']+)'/i);
      const jointName = jointMatch?.[1];
      const axisTag = findChildTagInElementBlock(tags, "joint", jointName, "axis", diagOffset);

      if (axisTag) {
        const xyzAttr = getScannedAttr(axisTag, "xyz");
        const editRange = xyzAttr
          ? lineIndex.rangeFromOffsets(xyzAttr.nameStart, xyzAttr.quoteEnd)
          : lineIndex.rangeFromOffsets(axisTag.start, axisTag.end);
        const newText = xyzAttr ? 'xyz="0 0 1"' : '<axis xyz="0 0 1"/>';
        const dedupKey = `axis:${editRange.start.line}:${editRange.start.character}`;
        if (!seenEdits.has(dedupKey)) {
          seenEdits.add(dedupKey);
          actions.push({
            title: jointName
              ? `Fix zero-norm axis on joint '${jointName}' to xyz="0 0 1"`
              : 'Fix zero-norm axis to xyz="0 0 1"',
            kind: "quickfix",
            diagnostics: [rawDiag],
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [{ range: editRange, newText }],
              },
            },
          });
        }
      }
      continue;
    }

    // 2. Invalid inertia tensor / triangle inequality (M7503 inertia or M7510) -> positive diagonal defaults
    if (code === "M7510" || (code === "M7503" && /inertia/i.test(message))) {
      const linkMatch = message.match(/link\s+'([^']+)'/i);
      const linkName = linkMatch?.[1];
      const inertiaTag = findChildTagInElementBlock(tags, "link", linkName, "inertia", diagOffset);

      if (inertiaTag) {
        const editRange = lineIndex.rangeFromOffsets(inertiaTag.start, inertiaTag.end);
        const newText = '<inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.01"/>';
        const dedupKey = `inertia:${editRange.start.line}:${editRange.start.character}`;
        if (!seenEdits.has(dedupKey)) {
          seenEdits.add(dedupKey);
          actions.push({
            title: linkName
              ? `Set positive diagonal inertia defaults on link '${linkName}'`
              : "Set positive diagonal inertia defaults",
            kind: "quickfix",
            diagnostics: [rawDiag],
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [{ range: editRange, newText }],
              },
            },
          });
        }
      }
      continue;
    }
  }

  return actions;
}

// ── Semantic Tokens ──────────────────────────────────────────────────────────

interface RawSemanticToken {
  line: number;
  char: number;
  length: number;
  typeIndex: number;
  modifier: number;
}

const NUMERIC_ATTR_NAMES = new Set([
  "xyz",
  "rpy",
  "value",
  "ixx",
  "ixy",
  "ixz",
  "iyy",
  "iyz",
  "izz",
  "lower",
  "upper",
  "effort",
  "velocity",
  "damping",
  "friction",
  "multiplier",
  "offset",
  "radius",
  "length",
  "size",
  "scale",
  "rgba",
]);

const JOINT_TYPE_SET = new Set(["revolute", "continuous", "prismatic", "fixed", "floating", "planar"]);

/**
 * Computes LSP delta-encoded semantic tokens (`number[]` of 5-tuples:
 * `[deltaLine, deltaStart, length, tokenType, tokenModifiers]`) matching the
 * standard ModelScript semantic token legend.
 */
export function computeUrdfSemanticTokensData(content: string): number[] {
  const { tags, comments } = scanXmlTagsAndComments(content);
  const lineIndex = new LineIndex(content);
  const rawTokens: RawSemanticToken[] = [];

  const pushSpan = (startOffset: number, endOffset: number, typeIndex: number, modifier = 0): void => {
    if (endOffset <= startOffset) return;
    const startPos = lineIndex.positionAt(startOffset);
    const endPos = lineIndex.positionAt(endOffset);
    if (startPos.line === endPos.line) {
      rawTokens.push({
        line: startPos.line,
        char: startPos.character,
        length: endPos.character - startPos.character,
        typeIndex,
        modifier,
      });
    } else {
      // Split multi-line tokens (e.g. multi-line comments) per line as required by LSP spec
      const lines = content.slice(startOffset, endOffset).split(/\r?\n/);
      let curOffset = startOffset;
      for (const seg of lines) {
        if (seg.length > 0) {
          const p = lineIndex.positionAt(curOffset);
          rawTokens.push({
            line: p.line,
            char: p.character,
            length: seg.length,
            typeIndex,
            modifier,
          });
        }
        curOffset += seg.length;
        if (content[curOffset] === "\r") curOffset++;
        if (content[curOffset] === "\n") curOffset++;
      }
    }
  };

  // Comments
  for (const comment of comments) {
    pushSpan(comment.start, comment.end, TOKEN_TYPE.comment);
  }

  // Tags & attributes
  for (const tag of tags) {
    const colonIdx = tag.name.indexOf(":");
    if (colonIdx > 0) {
      // Namespace prefix (e.g. `xacro`) + macro/directive name
      pushSpan(tag.nameStart, tag.nameStart + colonIdx, TOKEN_TYPE.namespace);
      const localName = tag.name.slice(colonIdx + 1).toLowerCase();
      const isControl =
        localName === "property" ||
        localName === "macro" ||
        localName === "arg" ||
        localName === "if" ||
        localName === "unless" ||
        localName === "include";
      pushSpan(tag.nameStart + colonIdx + 1, tag.nameEnd, isControl ? TOKEN_TYPE.keyword : TOKEN_TYPE.function);
    } else {
      pushSpan(tag.nameStart, tag.nameEnd, TOKEN_TYPE.keyword);
    }

    const lowerTag = tag.name.toLowerCase();
    for (const attr of tag.attrs) {
      // Attribute name
      const attrColon = attr.name.indexOf(":");
      if (attrColon > 0) {
        pushSpan(attr.nameStart, attr.nameStart + attrColon, TOKEN_TYPE.namespace);
        pushSpan(attr.nameStart + attrColon + 1, attr.nameEnd, TOKEN_TYPE.parameter);
      } else {
        pushSpan(attr.nameStart, attr.nameEnd, TOKEN_TYPE.parameter);
      }

      // Attribute value
      const lowerAttr = attr.name.toLowerCase();
      if (lowerTag === "link" && lowerAttr === "name") {
        pushSpan(attr.valueStart, attr.valueEnd, TOKEN_TYPE.class, TOKEN_MOD_DECLARATION);
      } else if ((lowerTag === "parent" || lowerTag === "child") && lowerAttr === "link") {
        pushSpan(attr.valueStart, attr.valueEnd, TOKEN_TYPE.class);
      } else if (lowerTag === "joint" && lowerAttr === "name") {
        pushSpan(attr.valueStart, attr.valueEnd, TOKEN_TYPE.variable, TOKEN_MOD_DECLARATION);
      } else if (lowerTag === "mimic" && lowerAttr === "joint") {
        pushSpan(attr.valueStart, attr.valueEnd, TOKEN_TYPE.variable);
      } else if (lowerTag === "joint" && lowerAttr === "type" && JOINT_TYPE_SET.has(attr.value.toLowerCase())) {
        pushSpan(attr.valueStart, attr.valueEnd, TOKEN_TYPE.type);
      } else if (NUMERIC_ATTR_NAMES.has(lowerAttr)) {
        // Highlight individual numbers inside numeric attributes (e.g. xyz="0 0 1")
        const numRegex = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
        let match: RegExpExecArray | null = numRegex.exec(attr.value);
        let foundNumber = false;
        while (match !== null) {
          foundNumber = true;
          pushSpan(attr.valueStart + match.index, attr.valueStart + match.index + match[0].length, TOKEN_TYPE.number);
          match = numRegex.exec(attr.value);
        }
        if (!foundNumber) {
          pushSpan(attr.quoteStart, attr.quoteEnd, TOKEN_TYPE.string);
        }
      } else {
        pushSpan(attr.quoteStart, attr.quoteEnd, TOKEN_TYPE.string);
      }
    }
  }

  // Sort by (line, char) and remove overlapping tokens
  rawTokens.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));

  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  let prevEndLine = -1;
  let prevEndChar = -1;

  for (const tok of rawTokens) {
    if (tok.length <= 0) continue;
    if (tok.line === prevEndLine && tok.char < prevEndChar) continue;

    const deltaLine = tok.line - prevLine;
    const deltaChar = deltaLine === 0 ? tok.char - prevChar : tok.char;
    data.push(deltaLine, deltaChar, tok.length, tok.typeIndex, tok.modifier);

    prevLine = tok.line;
    prevChar = tok.char;
    prevEndLine = tok.line;
    prevEndChar = tok.char + tok.length;
  }

  return data;
}

// ── Inlay Hints ──────────────────────────────────────────────────────────────

function formatRadiansAsDegrees(rad: number): string {
  const deg = (rad * 180) / Math.PI;
  const normalized = Math.abs(deg) < 0.05 ? 0 : deg;
  return normalized > 0 ? `+${normalized.toFixed(1)}°` : `${normalized.toFixed(1)}°`;
}

function formatAxisSummary(rawAxis: string | undefined): string {
  if (!rawAxis) return "(1, 0, 0)";
  const parts = rawAxis
    .trim()
    .split(/\s+/)
    .map((s) => Number(s));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return `(${parts[0]}, ${parts[1]}, ${parts[2]})`;
  }
  return `(${rawAxis.trim()})`;
}

function jointDofSummary(jointType: string): { summary: string; hasAxis: boolean } {
  switch (jointType) {
    case "revolute":
      return { summary: "1-DOF revolute", hasAxis: true };
    case "continuous":
      return { summary: "1-DOF continuous", hasAxis: true };
    case "prismatic":
      return { summary: "1-DOF prismatic", hasAxis: true };
    case "planar":
      return { summary: "3-DOF planar", hasAxis: true };
    case "floating":
      return { summary: "6-DOF floating", hasAxis: false };
    case "fixed":
      return { summary: "0-DOF fixed", hasAxis: false };
    default:
      return { summary: jointType, hasAxis: true };
  }
}

/**
 * Computes LSP inlay hints for URDF documents:
 * - Joint DOF type + axis summary on `<joint ...>` lines
 * - Degree conversions (e.g. `[-90.0°, +90.0°]`) on `<limit lower="..." upper="..."/>` lines
 */
export function getUrdfInlayHints(
  content: string,
  range?: { start: { line: number }; end: { line: number } },
): LspInlayHint[] {
  const { tags } = scanXmlTagsAndComments(content);
  const lineIndex = new LineIndex(content);
  const hints: LspInlayHint[] = [];

  interface ActiveJointContext {
    tag: ScannedTag;
    jointName: string;
    jointType: string;
    axisRaw?: string | undefined;
  }

  let activeJoint: ActiveJointContext | null = null;

  const pushHint = (hint: LspInlayHint): void => {
    if (range && (hint.position.line < range.start.line || hint.position.line > range.end.line)) {
      return;
    }
    hints.push(hint);
  };

  const emitJointHint = (ctx: ActiveJointContext): void => {
    const { summary, hasAxis } = jointDofSummary(ctx.jointType);
    const axisPart = hasAxis ? ` · axis ${formatAxisSummary(ctx.axisRaw)}` : "";
    const pos = lineIndex.positionAt(ctx.tag.end);
    pushHint({
      position: pos,
      label: `${summary}${axisPart}`,
      kind: 1,
      paddingLeft: true,
      tooltip: ctx.jointName ? `Joint '${ctx.jointName}' (${summary})` : summary,
    });
  };

  for (const tag of tags) {
    const lowerTag = tag.name.toLowerCase();

    if (lowerTag === "joint") {
      if (tag.kind === "close") {
        if (activeJoint) {
          emitJointHint(activeJoint);
          activeJoint = null;
        }
        continue;
      }

      if (activeJoint) {
        emitJointHint(activeJoint);
        activeJoint = null;
      }

      const jointType = (getScannedAttr(tag, "type")?.value ?? "fixed").trim().toLowerCase();
      const jointName = (getScannedAttr(tag, "name")?.value ?? "").trim();
      const ctx: ActiveJointContext = { tag, jointName, jointType };

      if (tag.kind === "selfClosing") {
        emitJointHint(ctx);
      } else {
        activeJoint = ctx;
      }
      continue;
    }

    if (tag.kind === "close") continue;

    if (lowerTag === "axis" && activeJoint) {
      const xyzAttr = getScannedAttr(tag, "xyz");
      if (xyzAttr) {
        activeJoint.axisRaw = xyzAttr.value;
      }
      continue;
    }

    if (lowerTag === "limit") {
      const lowerAttr = getScannedAttr(tag, "lower");
      const upperAttr = getScannedAttr(tag, "upper");
      const lowerNum = lowerAttr !== undefined && lowerAttr.value.trim() !== "" ? Number(lowerAttr.value) : undefined;
      const upperNum = upperAttr !== undefined && upperAttr.value.trim() !== "" ? Number(upperAttr.value) : undefined;
      const hasLower = lowerNum !== undefined && Number.isFinite(lowerNum);
      const hasUpper = upperNum !== undefined && Number.isFinite(upperNum);

      if (!hasLower && !hasUpper) continue;

      const isPrismatic = activeJoint?.jointType === "prismatic";
      let label: string;
      if (isPrismatic) {
        if (hasLower && hasUpper) {
          label = `[${lowerNum} m, ${upperNum} m]`;
        } else if (hasLower) {
          label = `[>= ${lowerNum} m]`;
        } else {
          label = `[<= ${upperNum} m]`;
        }
      } else {
        if (hasLower && hasUpper) {
          label = `[${formatRadiansAsDegrees(lowerNum)}, ${formatRadiansAsDegrees(upperNum)}]`;
        } else if (hasLower) {
          label = `[>= ${formatRadiansAsDegrees(lowerNum)}]`;
        } else {
          label = `[<= ${formatRadiansAsDegrees(upperNum!)}]`;
        }
      }

      pushHint({
        position: lineIndex.positionAt(tag.end),
        label,
        kind: 1,
        paddingLeft: true,
        tooltip: isPrismatic ? "Prismatic stroke limits [m]" : "Angular joint limits in degrees",
      });
    }
  }

  if (activeJoint) {
    emitJointHint(activeJoint);
  }

  hints.sort((a, b) =>
    a.position.line !== b.position.line
      ? a.position.line - b.position.line
      : a.position.character - b.position.character,
  );
  return hints;
}
