// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat Linear-Memory SoA Scene & Schematic IR (Phase 0 Contract for 2D/3D/VR/Animation).

import { stdAlloc } from "../alloc/arena";

export struct SceneEntity {
  id: i32;
  tagPtr: usize;
  tagLen: i32;
  sheetId: i32;
  parentId: i32;
  d2X: f32;
  d2Y: f32;
  d2W: f32;
  d2H: f32;
  d2Rot: f32;
  d2Flags: i32;
  iconKind: i32;
  d3PosX: f32;
  d3PosY: f32;
  d3PosZ: f32;
  d3RotX: f32;
  d3RotY: f32;
  d3RotZ: f32;
  d3ScaleX: f32;
  d3ScaleY: f32;
  d3ScaleZ: f32;
  geomKind: i32;
  matId: i32;
  vrGrab: i32;
  vrMin: f32;
  vrMax: f32;
  camStopId: i32;
}

export struct SceneMaterial {
  id: i32;
  albedoRgba: i32;
  metallic: f32;
  roughness: f32;
  albedoTexId: i32;
  normalTexId: i32;
  roughTexId: i32;
  flags: i32;
}

export struct SceneRoute {
  id: i32;
  fromEntityId: i32;
  toEntityId: i32;
  sheetId: i32;
  routerKind: i32;
  crossingKind: i32;
  diameter: f32;
  flowSpeed: f32;
  pts2dPtr: usize;
  pts2dCount: i32;
  pts3dPtr: usize;
  pts3dCount: i32;
}

export struct SceneCameraStop {
  id: i32;
  eyeX: f32;
  eyeY: f32;
  eyeZ: f32;
  targetX: f32;
  targetY: f32;
  targetZ: f32;
  fovDeg: f32;
}

export struct SceneIr {
  entitiesPtr: usize;
  entityCount: i32;
  entityCap: i32;
  materialsPtr: usize;
  materialCount: i32;
  materialCap: i32;
  routesPtr: usize;
  routeCount: i32;
  routeCap: i32;
  camStopsPtr: usize;
  camStopCount: i32;
  camStopCap: i32;
}

function growArray(oldPtr: usize, oldCount: i32, newCap: i32, elemBytes: i32): usize {
  let newPtr: usize = stdAlloc(newCap * elemBytes);
  if (newPtr == 0) return oldPtr;
  if (oldPtr != 0 && oldCount > 0) {
    let copyBytes: i32 = oldCount * elemBytes;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newPtr + off, load<u8>(oldPtr + off));
    }
  }
  return newPtr;
}

export fn sceneIrCreate(): usize {
  let scPtr: usize = stdAlloc(sizeof(SceneIr));
  if (scPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);

  sc.entityCap = 32;
  sc.entityCount = 0;
  sc.entitiesPtr = stdAlloc(32 * (sizeof(SceneEntity) as i32));

  sc.materialCap = 16;
  sc.materialCount = 0;
  sc.materialsPtr = stdAlloc(16 * (sizeof(SceneMaterial) as i32));

  sc.routeCap = 32;
  sc.routeCount = 0;
  sc.routesPtr = stdAlloc(32 * (sizeof(SceneRoute) as i32));

  sc.camStopCap = 16;
  sc.camStopCount = 0;
  sc.camStopsPtr = stdAlloc(16 * (sizeof(SceneCameraStop) as i32));

  return scPtr;
}

export fn sceneIrGetEntity(scPtr: usize, entityId: i32): usize {
  if (scPtr == 0 || entityId <= 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  if (entityId > sc.entityCount) return 0;
  let stride: i32 = sizeof(SceneEntity) as i32;
  return sc.entitiesPtr + (((entityId - 1) * stride) as usize);
}

export fn sceneIrAddEntity(
  scPtr: usize,
  tagPtr: usize,
  tagLen: i32,
  sheetId: i32,
  parentId: i32
): i32 {
  if (scPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let stride: i32 = sizeof(SceneEntity) as i32;
  if (sc.entityCount >= sc.entityCap) {
    let newCap: i32 = sc.entityCap > 0 ? sc.entityCap * 2 : 32;
    sc.entitiesPtr = growArray(sc.entitiesPtr, sc.entityCount, newCap, stride);
    sc.entityCap = newCap;
  }
  let idx: i32 = sc.entityCount;
  let id: i32 = idx + 1;
  sc.entityCount = id;
  let entPtr: usize = sc.entitiesPtr + ((idx * stride) as usize);
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);
  ent.id = id;
  ent.tagPtr = tagPtr;
  ent.tagLen = tagLen;
  ent.sheetId = sheetId;
  ent.parentId = parentId;
  ent.d2X = 0.0 as f32;
  ent.d2Y = 0.0 as f32;
  ent.d2W = 64.0 as f32;
  ent.d2H = 64.0 as f32;
  ent.d2Rot = 0.0 as f32;
  ent.d2Flags = 0;
  ent.iconKind = 0;
  ent.d3PosX = 0.0 as f32;
  ent.d3PosY = 0.0 as f32;
  ent.d3PosZ = 0.0 as f32;
  ent.d3RotX = 0.0 as f32;
  ent.d3RotY = 0.0 as f32;
  ent.d3RotZ = 0.0 as f32;
  ent.d3ScaleX = 1.0 as f32;
  ent.d3ScaleY = 1.0 as f32;
  ent.d3ScaleZ = 1.0 as f32;
  ent.geomKind = 0;
  ent.matId = 0;
  ent.vrGrab = 0;
  ent.vrMin = 0.0 as f32;
  ent.vrMax = 1.0 as f32;
  ent.camStopId = 0;
  return id;
}

export fn sceneIrGetMaterial(scPtr: usize, matId: i32): usize {
  if (scPtr == 0 || matId <= 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  if (matId > sc.materialCount) return 0;
  let stride: i32 = sizeof(SceneMaterial) as i32;
  return sc.materialsPtr + (((matId - 1) * stride) as usize);
}

export fn sceneIrAddMaterial(
  scPtr: usize,
  albedoRgba: i32,
  metallic: f32,
  roughness: f32,
  flags: i32
): i32 {
  if (scPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let stride: i32 = sizeof(SceneMaterial) as i32;
  if (sc.materialCount >= sc.materialCap) {
    let newCap: i32 = sc.materialCap > 0 ? sc.materialCap * 2 : 16;
    sc.materialsPtr = growArray(sc.materialsPtr, sc.materialCount, newCap, stride);
    sc.materialCap = newCap;
  }
  let idx: i32 = sc.materialCount;
  let id: i32 = idx + 1;
  sc.materialCount = id;
  let matPtr: usize = sc.materialsPtr + ((idx * stride) as usize);
  let mat: SceneMaterial = changetype<SceneMaterial>(matPtr);
  mat.id = id;
  mat.albedoRgba = albedoRgba;
  mat.metallic = metallic;
  mat.roughness = roughness;
  mat.albedoTexId = 0;
  mat.normalTexId = 0;
  mat.roughTexId = 0;
  mat.flags = flags;
  return id;
}

export fn sceneIrGetRoute(scPtr: usize, routeId: i32): usize {
  if (scPtr == 0 || routeId <= 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  if (routeId > sc.routeCount) return 0;
  let stride: i32 = sizeof(SceneRoute) as i32;
  return sc.routesPtr + (((routeId - 1) * stride) as usize);
}

export fn sceneIrAddRoute(
  scPtr: usize,
  fromEntityId: i32,
  toEntityId: i32,
  sheetId: i32,
  routerKind: i32,
  crossingKind: i32,
  diameter: f32,
  flowSpeed: f32
): i32 {
  if (scPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let stride: i32 = sizeof(SceneRoute) as i32;
  if (sc.routeCount >= sc.routeCap) {
    let newCap: i32 = sc.routeCap > 0 ? sc.routeCap * 2 : 32;
    sc.routesPtr = growArray(sc.routesPtr, sc.routeCount, newCap, stride);
    sc.routeCap = newCap;
  }
  let idx: i32 = sc.routeCount;
  let id: i32 = idx + 1;
  sc.routeCount = id;
  let rPtr: usize = sc.routesPtr + ((idx * stride) as usize);
  let r: SceneRoute = changetype<SceneRoute>(rPtr);
  r.id = id;
  r.fromEntityId = fromEntityId;
  r.toEntityId = toEntityId;
  r.sheetId = sheetId;
  r.routerKind = routerKind;
  r.crossingKind = crossingKind;
  r.diameter = diameter;
  r.flowSpeed = flowSpeed;
  r.pts2dPtr = 0;
  r.pts2dCount = 0;
  r.pts3dPtr = 0;
  r.pts3dCount = 0;
  return id;
}

export fn sceneIrGetCameraStop(scPtr: usize, stopId: i32): usize {
  if (scPtr == 0 || stopId <= 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  if (stopId > sc.camStopCount) return 0;
  let stride: i32 = sizeof(SceneCameraStop) as i32;
  return sc.camStopsPtr + (((stopId - 1) * stride) as usize);
}

export fn sceneIrAddCameraStop(
  scPtr: usize,
  eyeX: f32,
  eyeY: f32,
  eyeZ: f32,
  targetX: f32,
  targetY: f32,
  targetZ: f32,
  fovDeg: f32
): i32 {
  if (scPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let stride: i32 = sizeof(SceneCameraStop) as i32;
  if (sc.camStopCount >= sc.camStopCap) {
    let newCap: i32 = sc.camStopCap > 0 ? sc.camStopCap * 2 : 16;
    sc.camStopsPtr = growArray(sc.camStopsPtr, sc.camStopCount, newCap, stride);
    sc.camStopCap = newCap;
  }
  let idx: i32 = sc.camStopCount;
  let id: i32 = idx + 1;
  sc.camStopCount = id;
  let cPtr: usize = sc.camStopsPtr + ((idx * stride) as usize);
  let cam: SceneCameraStop = changetype<SceneCameraStop>(cPtr);
  cam.id = id;
  cam.eyeX = eyeX;
  cam.eyeY = eyeY;
  cam.eyeZ = eyeZ;
  cam.targetX = targetX;
  cam.targetY = targetY;
  cam.targetZ = targetZ;
  cam.fovDeg = fovDeg;
  return id;
}
