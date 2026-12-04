// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Self-contained procedural Wavefront `.obj` mesh library for the Modelica
 * industrial 3-DOF robotic packing cell (`RoboticArmMultiBody.mo`).
 *
 * All meshes are defined in canonical MSL `Visualizers.Advanced.Shape` local
 * coordinates (`+X` = `lengthDirection`, `+Y` = `widthDirection`,
 * `+Z` = `lengthDirection × widthDirection`) so each component can be mounted directly
 * with `length = width = height` equal to its physical scale.
 */

export const ROBOT_ARM_RESOURCE_URIS = [
  "modelica://ModelScript/Resources/RobotArm/base_flange.obj",
  "modelica://ModelScript/Resources/RobotArm/slew_ring.obj",
  "modelica://ModelScript/Resources/RobotArm/shoulder_turret.obj",
  "modelica://ModelScript/Resources/RobotArm/upper_arm.obj",
  "modelica://ModelScript/Resources/RobotArm/elbow_motor.obj",
  "modelica://ModelScript/Resources/RobotArm/forearm.obj",
  "modelica://ModelScript/Resources/RobotArm/gripper.obj",
  "modelica://ModelScript/Resources/RobotArm/conveyor.obj",
  "modelica://ModelScript/Resources/RobotArm/conveyor_belt.obj",
  "modelica://ModelScript/Resources/RobotArm/packing_stand.obj",
  "modelica://ModelScript/Resources/RobotArm/packing_box.obj",
  "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
] as const;

type Vec3 = [number, number, number];
type Vec2 = [number, number];

class ObjBuilder {
  private readonly lines: string[] = [];
  private vertCount = 0;

  constructor(objectName: string) {
    this.lines.push(`# ModelScript Procedural Industrial Robot Arm Mesh: ${objectName}`);
    this.lines.push(`o ${objectName}`);
  }

  addVertex(x: number, y: number, z: number): number {
    this.lines.push(`v ${x.toFixed(5)} ${y.toFixed(5)} ${z.toFixed(5)}`);
    this.vertCount += 1;
    return this.vertCount;
  }

  addTriangle(a: number, b: number, c: number): void {
    this.lines.push(`f ${a} ${b} ${c}`);
  }

  addQuad(a: number, b: number, c: number, d: number): void {
    this.lines.push(`f ${a} ${b} ${c}`);
    this.lines.push(`f ${a} ${c} ${d}`);
  }

  /**
   * Lofts a sequence of closed cross-section rings along an arbitrary axis.
   * Each ring is an array of 3D points ordered CCW when looking along `+axis`.
   * Caps the start and end faces automatically.
   */
  addLoft(rings: Vec3[][], centers?: Vec3[]): void {
    if (rings.length < 2) return;
    const n = rings[0]!.length;
    if (n < 3) return;

    const ringIndices: number[][] = [];
    for (const ring of rings) {
      const idxRing: number[] = [];
      for (const [x, y, z] of ring) {
        idxRing.push(this.addVertex(x, y, z));
      }
      ringIndices.push(idxRing);
    }

    for (let r = 0; r + 1 < ringIndices.length; r++) {
      const r0 = ringIndices[r]!;
      const r1 = ringIndices[r + 1]!;
      for (let i = 0; i < n; i++) {
        const next = (i + 1) % n;
        this.addQuad(r0[i]!, r0[next]!, r1[next]!, r1[i]!);
      }
    }

    const first = rings[0]!;
    const last = rings[rings.length - 1]!;
    const cStart = centers?.[0] ?? averageRing(first);
    const cEnd = centers?.[centers.length - 1] ?? averageRing(last);
    const cStartIdx = this.addVertex(cStart[0], cStart[1], cStart[2]);
    const cEndIdx = this.addVertex(cEnd[0], cEnd[1], cEnd[2]);

    const firstIdx = ringIndices[0]!;
    const lastIdx = ringIndices[ringIndices.length - 1]!;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      this.addTriangle(cStartIdx, firstIdx[next]!, firstIdx[i]!);
      this.addTriangle(cEndIdx, lastIdx[i]!, lastIdx[next]!);
    }
  }

  /**
   * Adds a revolved cylinder/frustum/bevel profile along `+X`, `+Y`, or `+Z`.
   * Profile entries are `[axialCoord, radius]`, ordered in increasing axial coordinate.
   */
  addLathe(
    axis: "x" | "y" | "z",
    profile: Array<[number, number]>,
    segments: number,
    offset: Vec3 = [0, 0, 0],
    phaseRad = 0,
  ): void {
    const rings: Vec3[][] = [];
    const centers: Vec3[] = [];
    for (const [t, r] of profile) {
      const ring: Vec3[] = [];
      for (let i = 0; i < segments; i++) {
        const ang = phaseRad + (i * Math.PI * 2) / segments;
        const c = Math.cos(ang) * r;
        const s = Math.sin(ang) * r;
        if (axis === "x") {
          ring.push([offset[0] + t, offset[1] + c, offset[2] + s]);
        } else if (axis === "y") {
          ring.push([offset[0] + s, offset[1] + t, offset[2] + c]);
        } else {
          ring.push([offset[0] + c, offset[1] + s, offset[2] + t]);
        }
      }
      rings.push(ring);
      if (axis === "x") centers.push([offset[0] + t, offset[1], offset[2]]);
      else if (axis === "y") centers.push([offset[0], offset[1] + t, offset[2]]);
      else centers.push([offset[0], offset[1], offset[2] + t]);
    }
    this.addLoft(rings, centers);
  }

  /**
   * Adds a lofted chamfered-rectangle section along `+X`.
   * Each section specifies `[x, yMin, yMax, zMin, zMax, chamfer]`.
   */
  addChamferedBeamX(sections: Array<{ x: number; y0: number; y1: number; z0: number; z1: number; ch: number }>): void {
    const rings: Vec3[][] = sections.map(({ x, y0, y1, z0, z1, ch }) => {
      const cy = Math.min(ch, (y1 - y0) * 0.42);
      const cz = Math.min(ch, (z1 - z0) * 0.42);
      // Ordered CCW in (Y, Z) when looking along +X
      const pts: Vec2[] = [
        [y1 - cy, z0],
        [y1, z0 + cz],
        [y1, z1 - cz],
        [y1 - cy, z1],
        [y0 + cy, z1],
        [y0, z1 - cz],
        [y0, z0 + cz],
        [y0 + cy, z0],
      ];
      return pts.map(([py, pz]) => [x, py, pz]);
    });
    this.addLoft(rings);
  }

  build(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

function averageRing(ring: Vec3[]): Vec3 {
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const [x, y, z] of ring) {
    sx += x;
    sy += y;
    sz += z;
  }
  const inv = 1 / ring.length;
  return [sx * inv, sy * inv, sz * inv];
}

function buildBaseFlangeObj(): string {
  const b = new ObjBuilder("base_flange");
  // Main bolted mounting flange with beveled upper rim + stepped inner collar
  b.addLathe(
    "x",
    [
      [0.0, 0.62],
      [0.11, 0.62],
      [0.14, 0.58],
      [0.145, 0.48],
      [0.18, 0.48],
    ],
    24,
  );
  // 8 raised hex anchor bolts evenly spaced around flange ring
  for (let i = 0; i < 8; i++) {
    const ang = (i * Math.PI * 2) / 8 + Math.PI / 8;
    const by = Math.cos(ang) * 0.535;
    const bz = Math.sin(ang) * 0.535;
    b.addLathe(
      "x",
      [
        [0.12, 0.042],
        [0.175, 0.042],
        [0.19, 0.032],
      ],
      6,
      [0, by, bz],
      ang,
    );
  }
  return b.build();
}

function buildSlewRingObj(): string {
  const b = new ObjBuilder("slew_ring");
  // Thick dark rotary slew bearing collar with subtle stepped seal lip
  b.addLathe(
    "x",
    [
      [0.18, 0.445],
      [0.195, 0.465],
      [0.385, 0.465],
      [0.4, 0.445],
    ],
    24,
  );
  // Dark side/rear servo motor housing mounted to the turret flank
  b.addLathe(
    "x",
    [
      [0.54, 0.115],
      [0.83, 0.115],
      [0.86, 0.098],
      [0.88, 0.098],
    ],
    16,
    [0, -0.34, 0.16],
  );
  // End cap boss on opposite shoulder side
  b.addLathe(
    "z",
    [
      [-0.29, 0.13],
      [-0.25, 0.145],
      [-0.22, 0.145],
    ],
    16,
    [1.0, 0, 0],
  );
  return b.build();
}

function buildShoulderTurretObj(): string {
  const b = new ObjBuilder("shoulder_turret");
  // Circular upper pedestal base
  b.addLathe(
    "x",
    [
      [0.4, 0.44],
      [0.55, 0.44],
      [0.59, 0.41],
    ],
    24,
  );
  // Sculpted sloped/chamfered shoulder cradle rising to the pivot center (x = 1.0)
  b.addChamferedBeamX([
    { x: 0.57, y0: -0.37, y1: 0.37, z0: -0.25, z1: 0.25, ch: 0.09 },
    { x: 0.74, y0: -0.34, y1: 0.28, z0: -0.24, z1: 0.24, ch: 0.08 },
    { x: 0.92, y0: -0.24, y1: 0.22, z0: -0.23, z1: 0.23, ch: 0.07 },
    { x: 1.02, y0: -0.2, y1: 0.2, z0: -0.22, z1: 0.22, ch: 0.06 },
  ]);
  // Rounded horizontal cylindrical shoulder drum centered at (x = 1.0, y = 0, z = 0) along Z
  b.addLathe(
    "z",
    [
      [-0.26, 0.205],
      [-0.235, 0.24],
      [0.235, 0.24],
      [0.26, 0.205],
    ],
    20,
    [1.0, 0, 0],
  );
  return b.build();
}

function buildUpperArmObj(): string {
  const b = new ObjBuilder("upper_arm");
  // Proximal shoulder clevis drum centered at (0, 0, 0) along Z
  b.addLathe(
    "z",
    [
      [-0.145, 0.125],
      [-0.125, 0.152],
      [0.125, 0.152],
      [0.145, 0.125],
    ],
    20,
    [0, 0, 0],
  );
  // Sculpted chamfered industrial upper-arm casting with mid-span stepped waist
  b.addChamferedBeamX([
    { x: 0.04, y0: -0.14, y1: 0.14, z0: -0.13, z1: 0.13, ch: 0.045 },
    { x: 0.24, y0: -0.135, y1: 0.15, z0: -0.125, z1: 0.125, ch: 0.042 },
    { x: 0.44, y0: -0.11, y1: 0.125, z0: -0.105, z1: 0.105, ch: 0.036 },
    { x: 0.56, y0: -0.095, y1: 0.105, z0: -0.095, z1: 0.095, ch: 0.032 },
    { x: 0.94, y0: -0.105, y1: 0.105, z0: -0.105, z1: 0.105, ch: 0.035 },
  ]);
  // Distal elbow drum centered at (1.0, 0, 0) along Z
  b.addLathe(
    "z",
    [
      [-0.135, 0.11],
      [-0.115, 0.132],
      [0.115, 0.132],
      [0.135, 0.11],
    ],
    20,
    [1.0, 0, 0],
  );
  return b.build();
}

function buildElbowMotorObj(): string {
  const b = new ObjBuilder("elbow_motor");
  // Rear dark servo motor can extending along -Z from the elbow joint
  b.addLathe(
    "z",
    [
      [-0.255, 0.075],
      [-0.24, 0.095],
      [-0.12, 0.095],
      [-0.105, 0.11],
    ],
    18,
    [0, 0, 0],
  );
  // Front dark bearing seal cap on +Z (clears upperArm elbow drum cleanly)
  b.addLathe(
    "z",
    [
      [0.12, 0.115],
      [0.172, 0.115],
      [0.192, 0.095],
    ],
    18,
    [0, 0, 0],
  );
  return b.build();
}

function buildForearmObj(): string {
  const b = new ObjBuilder("forearm");
  // Proximal rounded elbow clevis centered at (0, 0, 0) along Z
  b.addLathe(
    "z",
    [
      [-0.135, 0.12],
      [-0.115, 0.145],
      [0.115, 0.145],
      [0.135, 0.12],
    ],
    20,
    [0, 0, 0],
  );
  // Stepped forearm transition widening into a boxy chamfered wrist housing
  b.addChamferedBeamX([
    { x: 0.06, y0: -0.13, y1: 0.13, z0: -0.12, z1: 0.12, ch: 0.04 },
    { x: 0.28, y0: -0.095, y1: 0.095, z0: -0.095, z1: 0.095, ch: 0.032 },
    { x: 0.48, y0: -0.088, y1: 0.088, z0: -0.09, z1: 0.09, ch: 0.03 },
    { x: 0.56, y0: -0.118, y1: 0.118, z0: -0.112, z1: 0.112, ch: 0.038 },
    { x: 0.88, y0: -0.118, y1: 0.118, z0: -0.112, z1: 0.112, ch: 0.038 },
    { x: 0.96, y0: -0.092, y1: 0.092, z0: -0.092, z1: 0.092, ch: 0.03 },
  ]);
  // Rounded wrist output flange at x = 1.0
  b.addLathe(
    "x",
    [
      [0.94, 0.095],
      [0.985, 0.095],
      [1.005, 0.082],
    ],
    18,
  );
  return b.build();
}

function buildGripperObj(): string {
  const b = new ObjBuilder("gripper");
  // Tapered chamfered trapezoidal dark gripper body (x in [0.0, 0.62])
  b.addChamferedBeamX([
    { x: 0.0, y0: -0.25, y1: 0.25, z0: -0.23, z1: 0.23, ch: 0.075 },
    { x: 0.26, y0: -0.46, y1: 0.46, z0: -0.31, z1: 0.31, ch: 0.09 },
    { x: 0.56, y0: -0.46, y1: 0.46, z0: -0.31, z1: 0.31, ch: 0.09 },
    { x: 0.63, y0: -0.41, y1: 0.41, z0: -0.27, z1: 0.27, ch: 0.075 },
  ]);
  // Left parallel jaw finger (y in [-0.35, -0.09])
  b.addChamferedBeamX([
    { x: 0.58, y0: -0.35, y1: -0.09, z0: -0.19, z1: 0.19, ch: 0.045 },
    { x: 0.92, y0: -0.33, y1: -0.09, z0: -0.18, z1: 0.18, ch: 0.045 },
    { x: 1.0, y0: -0.29, y1: -0.1, z0: -0.15, z1: 0.15, ch: 0.04 },
  ]);
  // Right parallel jaw finger (y in [0.09, 0.35])
  b.addChamferedBeamX([
    { x: 0.58, y0: 0.09, y1: 0.35, z0: -0.19, z1: 0.19, ch: 0.045 },
    { x: 0.92, y0: 0.09, y1: 0.33, z0: -0.18, z1: 0.18, ch: 0.045 },
    { x: 1.0, y0: 0.1, y1: 0.29, z0: -0.15, z1: 0.15, ch: 0.04 },
  ]);
  return b.build();
}

function addBoxBeam(
  b: ObjBuilder,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  ch = 0.004,
): void {
  b.addChamferedBeamX([
    { x: x0, y0, y1, z0, z1, ch },
    { x: x1, y0, y1, z0, z1, ch },
  ]);
}

function buildConveyorObj(): string {
  const b = new ObjBuilder("conveyor");
  // Side extruded aluminum rails (belt bed runs along X in [-0.82, 0.20])
  for (const sgn of [-1, 1] as const) {
    const z0 = sgn < 0 ? -0.145 : 0.108;
    const z1 = sgn < 0 ? -0.108 : 0.145;
    addBoxBeam(b, -0.82, 0.2, 0.215, 0.285, z0, z1, 0.005);
    // Raised polycarbonate/steel product guide rails
    const gz0 = sgn < 0 ? -0.095 : 0.072;
    const gz1 = sgn < 0 ? -0.072 : 0.095;
    addBoxBeam(b, -0.8, 0.09, 0.295, 0.335, gz0, gz1, 0.003);
    // Guide rail mounting stanchions
    for (const sx of [-0.68, -0.34, 0.02]) {
      const sz0 = sgn < 0 ? -0.125 : 0.085;
      const sz1 = sgn < 0 ? -0.085 : 0.125;
      addBoxBeam(b, sx - 0.012, sx + 0.012, 0.275, 0.332, sz0, sz1, 0.002);
    }
  }
  // End tension rollers at feed & pick ends
  for (const rx of [-0.79, 0.17]) {
    b.addLathe(
      "z",
      [
        [-0.115, 0.024],
        [0.115, 0.024],
      ],
      16,
      [rx, 0.254, 0],
    );
  }
  // Pick-station end-stop bumper (stops arriving can right at x = 0.00)
  addBoxBeam(b, 0.048, 0.078, 0.285, 0.342, -0.088, 0.088, 0.004);
  // 4 tubular legs + foot pads + lower cross braces
  for (const lx of [-0.7, 0.1]) {
    for (const lz of [-0.122, 0.122]) {
      addBoxBeam(b, lx - 0.018, lx + 0.018, 0.014, 0.22, lz - 0.018, lz + 0.018, 0.003);
      b.addLathe(
        "y",
        [
          [0.0, 0.032],
          [0.014, 0.026],
        ],
        12,
        [lx, 0, lz],
      );
    }
    addBoxBeam(b, lx - 0.014, lx + 0.014, 0.075, 0.105, -0.118, 0.118, 0.002);
  }
  return b.build();
}

function buildConveyorBeltObj(): string {
  const b = new ObjBuilder("conveyor_belt");
  // Main elastomer conveyor belt bed (top surface at y = 0.280)
  addBoxBeam(b, -0.785, 0.165, 0.232, 0.278, -0.106, 0.106, 0.003);
  // Subtle transverse belt cleats/ribs along top deck
  for (let cx = -0.72; cx <= 0.12; cx += 0.14) {
    addBoxBeam(b, cx - 0.008, cx + 0.008, 0.277, 0.281, -0.102, 0.102, 0.001);
  }
  return b.build();
}

function buildPackingStandObj(): string {
  const b = new ObjBuilder("packing_stand");
  // Top support plate (tabletop top surface at y = 0.180)
  addBoxBeam(b, -0.24, 0.24, 0.155, 0.18, -0.17, 0.17, 0.004);
  // 4 corner pedestal legs with leveler feet
  for (const lx of [-0.2, 0.2]) {
    for (const lz of [-0.13, 0.13]) {
      addBoxBeam(b, lx - 0.018, lx + 0.018, 0.012, 0.16, lz - 0.018, lz + 0.018, 0.003);
      addBoxBeam(b, lx - 0.028, lx + 0.028, 0.0, 0.014, lz - 0.028, lz + 0.028, 0.003);
    }
  }
  return b.build();
}

function buildPackingBoxObj(): string {
  const b = new ObjBuilder("packing_box");
  // Open-top corrugated carton resting on stand (y = 0.180..0.345, interior floor y = 0.198)
  addBoxBeam(b, -0.205, 0.205, 0.18, 0.198, -0.145, 0.145, 0.002);
  // Front & back longitudinal walls (z = -0.145..-0.131 and +0.131..+0.145)
  addBoxBeam(b, -0.205, 0.205, 0.196, 0.345, -0.145, -0.131, 0.002);
  addBoxBeam(b, -0.205, 0.205, 0.196, 0.345, 0.131, 0.145, 0.002);
  // Left & right end walls (x = -0.205..-0.191 and +0.191..+0.205)
  addBoxBeam(b, -0.205, -0.191, 0.196, 0.345, -0.133, 0.133, 0.002);
  addBoxBeam(b, 0.191, 0.205, 0.196, 0.345, -0.133, 0.133, 0.002);
  // Open outward-angled top cardboard flaps (all 4 sides)
  const addSlopedFlapZ = (zBase0: number, zBase1: number, zTip0: number, zTip1: number) => {
    b.addLoft([
      [
        [-0.195, 0.344, zBase0],
        [-0.195, 0.344, zBase1],
        [-0.195, 0.376, zTip1],
        [-0.195, 0.376, zTip0],
      ],
      [
        [0.195, 0.344, zBase0],
        [0.195, 0.344, zBase1],
        [0.195, 0.376, zTip1],
        [0.195, 0.376, zTip0],
      ],
    ]);
  };
  addSlopedFlapZ(-0.144, -0.132, -0.188, -0.176);
  addSlopedFlapZ(0.132, 0.144, 0.176, 0.188);
  const addSlopedFlapX = (xBase0: number, xBase1: number, xTip0: number, xTip1: number) => {
    b.addLoft([
      [
        [xBase0, 0.344, -0.132],
        [xBase1, 0.344, -0.132],
        [xTip1, 0.372, -0.132],
        [xTip0, 0.372, -0.132],
      ],
      [
        [xBase0, 0.344, 0.132],
        [xBase1, 0.344, 0.132],
        [xTip1, 0.372, 0.132],
        [xTip0, 0.372, 0.132],
      ],
    ]);
  };
  addSlopedFlapX(-0.204, -0.192, -0.244, -0.232);
  addSlopedFlapX(0.192, 0.204, 0.232, 0.244);
  return b.build();
}

function buildSodaCanObj(): string {
  const b = new ObjBuilder("soda_can");
  // Revolved aluminum beverage can along +X (height 0.14 m, body radius 0.035 m)
  b.addLathe(
    "x",
    [
      [0.0, 0.025],
      [0.004, 0.028],
      [0.012, 0.035],
      [0.116, 0.035],
      [0.129, 0.029],
      [0.136, 0.0305],
      [0.14, 0.027],
    ],
    20,
  );
  return b.build();
}

const BUILTIN_MESH_GENERATORS: Record<string, () => string> = {
  "modelica://modelscript/resources/robotarm/base_flange.obj": buildBaseFlangeObj,
  "modelica://modelscript/resources/robotarm/slew_ring.obj": buildSlewRingObj,
  "modelica://modelscript/resources/robotarm/shoulder_turret.obj": buildShoulderTurretObj,
  "modelica://modelscript/resources/robotarm/upper_arm.obj": buildUpperArmObj,
  "modelica://modelscript/resources/robotarm/elbow_motor.obj": buildElbowMotorObj,
  "modelica://modelscript/resources/robotarm/forearm.obj": buildForearmObj,
  "modelica://modelscript/resources/robotarm/gripper.obj": buildGripperObj,
  "modelica://modelscript/resources/robotarm/conveyor.obj": buildConveyorObj,
  "modelica://modelscript/resources/robotarm/conveyor_belt.obj": buildConveyorBeltObj,
  "modelica://modelscript/resources/robotarm/packing_stand.obj": buildPackingStandObj,
  "modelica://modelscript/resources/robotarm/packing_box.obj": buildPackingBoxObj,
  "modelica://modelscript/resources/robotarm/soda_can.obj": buildSodaCanObj,
};

const builtinMeshCache = new Map<string, string>();

/**
 * Resolves built-in self-contained Modelica resource URIs (such as the sculpted
 * industrial robot arm `.obj` meshes) without external network or disk fetches.
 */
export function resolveBuiltinModelicaResource(uri: string): string | undefined {
  const key = (uri || "").trim().toLowerCase().split(/[?#]/)[0] ?? "";
  if (!key) return undefined;
  const cached = builtinMeshCache.get(key);
  if (cached !== undefined) return cached;
  const generator = BUILTIN_MESH_GENERATORS[key];
  if (!generator) return undefined;
  const objText = generator();
  builtinMeshCache.set(key, objText);
  return objText;
}
