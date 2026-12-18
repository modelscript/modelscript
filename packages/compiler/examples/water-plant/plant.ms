// SPDX-License-Identifier: AGPL-3.0-or-later
// Code-First Water Treatment Plant Model: Multi-Sheet P&ID, 3D PBR Scene, VR Controls, & Hydraulics.

@sheet(id="P-201", title="Intake & Pre-Aeration", viewBox=[0, 0, 1200, 800])
@sheet(id="P-204", title="Permeate Recovery", viewBox=[0, 0, 1200, 800])
@tour(id="overview", duration=30.0, stops=["PMP-080101", "PMP-160101", "VLV-160102", "TNK-160100", "TNK-050100"])

@view({
  tag: "PMP-080101",
  d2: { sheet: "P-201", pos: [140, 320], size: [64, 64], icon: IconKind.CentrifugalPump, jump3d: true },
  d3: {
    pos: [-7.5, 0.0, 2.5],
    rot: [0.0, 0.0, 0.0],
    scale: [1.1, 1.1, 1.1],
    geom: GeomKind.PumpFlanged,
    mat: { albedo: 0x2563eb, metallic: 0.75, roughness: 0.32 },
    cam: { eye: [-10.0, 2.2, 6.2], target: [-7.5, 0.6, 2.5], fov: 55.0 }
  },
  vr: { grab: VrGrab.None },
  anim: [{ var: "flowLps", target: "d3.rot[2]", gain: 0.5 }],
})
entity IntakePump {
  @ui(widget: "slider", min: 0.0, max: 80.0, unit: "L/s")
  param ratedFlowLps: f64 = 45.0;
  @ui(widget: "slider", min: 5.0, max: 60.0, unit: "m")
  param headM: f64 = 28.0;
}

@view({
  tag: "TNK-050100",
  d2: { sheet: "P-201", pos: [420, 280], size: [140, 110], icon: IconKind.TankOpen, jump3d: true },
  d3: {
    pos: [-2.0, 0.0, 2.5],
    rot: [0.0, 0.0, 0.0],
    scale: [1.0, 1.0, 1.0],
    geom: GeomKind.BasinOpen,
    mat: { albedo: 0x475569, metallic: 0.15, roughness: 0.65 },
    cam: { eye: [-2.0, 4.2, 8.5], target: [-2.0, 0.8, 2.5], fov: 58.0 }
  },
  vr: { grab: VrGrab.None },
  anim: [{ var: "levelM", target: "d3.scale[1]", gain: 0.25 }],
})
entity AerationBasin {
  @ui(widget: "slider", min: 0.2, max: 4.0, unit: "m")
  param levelM: f64 = 2.4;
  @ui(widget: "slider", min: 0.0, max: 12.0, unit: "mg/L")
  param dissolvedO2MgL: f64 = 6.8;
}

@view({
  tag: "PMP-160101",
  d2: { sheet: "P-204", pos: [180, 340], size: [64, 64], icon: IconKind.CentrifugalPump, jump3d: true },
  d3: {
    pos: [3.2, 0.0, 2.5],
    rot: [0.0, 0.0, 0.0],
    scale: [1.1, 1.1, 1.1],
    geom: GeomKind.PumpFlanged,
    mat: { albedo: 0x0284c7, metallic: 0.80, roughness: 0.28 },
    cam: { eye: [1.2, 2.0, 6.2], target: [3.2, 0.6, 2.5], fov: 55.0 }
  },
  vr: { grab: VrGrab.None },
  anim: [{ var: "flowLps", target: "d3.rot[2]", gain: 0.6 }],
})
entity PermeatePump {
  @ui(widget: "slider", min: 0.0, max: 70.0, unit: "L/s")
  param ratedFlowLps: f64 = 38.0;
  @ui(widget: "slider", min: 1.0, max: 25.0, unit: "bar")
  param dischargeBar: f64 = 12.5;
}

@view({
  tag: "VLV-160102",
  d2: { sheet: "P-204", pos: [440, 344], size: [56, 56], icon: IconKind.GateValve, jump3d: true },
  d3: {
    pos: [6.0, 0.9, 1.5],
    rot: [0.0, 0.0, 0.0],
    scale: [1.0, 1.0, 1.0],
    geom: GeomKind.HandwheelValve,
    mat: { albedo: 0x16a34a, metallic: 0.70, roughness: 0.35 },
    cam: { eye: [6.8, 2.1, 4.6], target: [6.0, 0.9, 1.5], fov: 52.0 }
  },
  vr: { grab: VrGrab.HingeY, limits: [0.0, 1.0], bind: self.opening },
  anim: [{ var: "opening", target: "d3.rot[1]", gain: 3.14159 }],
})
entity ControlValve {
  @ui(widget: "slider", min: 0.0, max: 1.0, unit: "pu")
  param opening: f64 = 0.85;
  @ui(widget: "slider", min: 10.0, max: 200.0, unit: "Cv")
  param cvMax: f64 = 120.0;
}

@view({
  tag: "TNK-160100",
  d2: { sheet: "P-204", pos: [740, 290], size: [120, 130], icon: IconKind.TankClosed, jump3d: true },
  d3: {
    pos: [9.5, 0.0, -1.5],
    rot: [0.0, 0.0, 0.0],
    scale: [1.0, 1.0, 1.0],
    geom: GeomKind.TankRibbed,
    mat: { albedo: 0x94a3b8, metallic: 0.85, roughness: 0.30 },
    cam: { eye: [12.5, 3.8, 4.5], target: [9.5, 1.8, -1.5], fov: 55.0 }
  },
  vr: { grab: VrGrab.None },
  anim: [{ var: "levelM", target: "d3.scale[1]", gain: 0.2 }],
})
entity PermeateTank {
  @ui(widget: "slider", min: 0.0, max: 5.0, unit: "m")
  param levelM: f64 = 3.2;
  @ui(widget: "slider", min: 10.0, max: 500.0, unit: "m3")
  param capacityM3: f64 = 150.0;
}

@view({
  d2: { sheet: "P-201", points: [[204, 352], [420, 352]], router: Router.Orthogonal },
  d3: { pipe: 0.32, flowSpeed: 1.8 },
  anim: [{ var: "flowLps", target: "d3.flowSpeed", gain: 0.04 }],
})
connect(IntakePump.out, AerationBasin.in);

@view({
  d2: { sheet: "P-201", points: [[560, 352], [720, 352]], router: Router.Orthogonal },
  d3: { pipe: 0.30, flowSpeed: 1.6 },
  anim: [{ var: "flowLps", target: "d3.flowSpeed", gain: 0.04 }],
})
connect(AerationBasin.out, PermeatePump.in);

@view({
  d2: { sheet: "P-204", points: [[244, 372], [440, 372]], router: Router.Orthogonal },
  d3: { pipe: 0.28, flowSpeed: 1.9 },
  anim: [{ var: "flowLps", target: "d3.flowSpeed", gain: 0.04 }],
})
connect(PermeatePump.out, ControlValve.in);

@view({
  d2: { sheet: "P-204", points: [[496, 372], [740, 372]], router: Router.Orthogonal },
  d3: { pipe: 0.28, flowSpeed: 1.9 },
  anim: [{ var: "flowLps", target: "d3.flowSpeed", gain: 0.04 }],
})
connect(ControlValve.out, PermeateTank.in);
