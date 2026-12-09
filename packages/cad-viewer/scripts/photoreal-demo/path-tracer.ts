// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";
import { synthesizeStudioSoftboxHdrTexture } from "../../src/HeroCadMaterials";
import { getColormapLutTexture } from "../../src/VtkRenderer";
import {
  DEMO_CAMERA_FOV_DEG,
  DEMO_CAMERA_POS,
  DEMO_CAMERA_TARGET,
  type DemoPhysicsMode,
  buildCfdStreamlines,
} from "./shared";

const PATH_TRACER_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const PATH_TRACER_FRAG = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform sampler2D uPrevAccum;
uniform sampler2D uEnvMap;
uniform sampler2D uCaeLut;
uniform sampler2D uStreamTex;
uniform int uStreamCount;
uniform int uStreamSegs;

uniform vec2 uResolution;
uniform int uSampleIndex;
uniform int uMode; // 0 = fea, 1 = cfd
uniform vec3 uCamPos;
uniform vec3 uCamTarget;
uniform float uCamFovRad;

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

// PCG hash RNG
uint pcgHash(inout uint state) {
  state = state * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

float rand01(inout uint state) {
  return float(pcgHash(state)) / 4294967296.0;
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float sdCylinderY(vec3 p, float r, float halfH) {
  vec2 d = abs(vec2(length(p.xz), p.y)) - vec2(r, halfH);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}

float sdCylinderX(vec3 p, float r, float halfL) {
  vec2 d = abs(vec2(length(p.yz), p.x)) - vec2(r, halfL);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}

float sdHexPrismY(vec3 p, vec2 h) {
  const vec3 k = vec3(-0.8660254, 0.5, 0.57735027);
  vec2 xz = abs(p.xz);
  xz -= 2.0 * min(dot(k.xy, xz), 0.0) * k.xy;
  vec2 d = vec2(
    length(xz - vec2(clamp(xz.x, -k.z * h.x, k.z * h.x), h.x)) * sign(xz.y - h.x),
    abs(p.y) - h.y
  );
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}

float sdTorusX(vec3 p, float R, float r) {
  vec2 q = vec2(length(p.yz) - R, p.x);
  return length(q) - r;
}

float sdTorusY(vec3 p, float R, float r) {
  vec2 q = vec2(length(p.xz) - R, p.y);
  return length(q) - r;
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a;
  vec3 ba = b - a;
  float h = clamp(dot(pa, ba) / max(1e-6, dot(ba, ba)), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

// Returns vec3(dist, matId, auxScalar)
// matId: 0 = CAE steel, 1 = raw brushed steel, 2 = machined polished steel, 3 = CFD streamline
vec3 mapScene(vec3 p) {
  // 1. Main horizontal header pipe (r=0.52) + vertical nozzle (r=0.48) with sculpted saddle fillet + weld lip
  float dPipe = sdCylinderX(p, 0.52, 2.2);
  float dNozzle = sdCylinderY(p - vec3(0.0, 0.535, 0.0), 0.48, 0.535);
  float dTee = smin(dPipe, dNozzle, 0.065);
  float teeSeam = abs(dPipe - dNozzle);
  dTee -= 0.0045 * exp(-teeSeam * teeSeam * 1400.0);

  // Upper blue-tinted flange (separated from lower flange by a crisp 0.004 parting seam)
  float dFlangeUpper = sdCylinderY(p - vec3(0.0, 1.158, 0.0), 0.620, 0.026) - 0.005;
  float dDomeSphere = length(p - vec3(0.0, 0.265, 0.0)) - 1.04;
  float dDomeCyl = sdCylinderY(p - vec3(0.0, 1.245, 0.0), 0.455, 0.085) - 0.006;
  float dDome = max(dDomeSphere, dDomeCyl);

  float dCae = min(dTee, min(dFlangeUpper, dDome));
  vec3 res = vec3(dCae, 0.0, 0.0);

  // 2. Lower raw-steel flange ring (parting gap at y=1.123..1.127 catches dark contact seam)
  float dFlangeLower = sdCylinderY(p - vec3(0.0, 1.094, 0.0), 0.620, 0.024) - 0.005;
  if (dFlangeLower < res.x) res = vec3(dFlangeLower, 1.0, 0.0);

  // 3. Polar-repeated 12 chamfered hex bolts + 12 hex nuts with subtle washer seat
  float rXZ = length(p.xz);
  float boltBand = abs(rXZ - 0.552);
  if (boltBand < 0.085 && p.y > 0.98 && p.y < 1.27) {
    float da = TAU / 12.0;
    float ang = atan(p.z, p.x) - 0.18;
    float localAng = mod(ang + 0.5 * da, da) - 0.5 * da;
    vec3 bp = vec3(cos(localAng) * rXZ - 0.552, p.y, sin(localAng) * rXZ);
    float dBolt = sdHexPrismY(bp - vec3(0.0, 1.202, 0.0), vec2(0.036, 0.019)) - 0.003;
    float dSeat = sdCylinderY(bp - vec3(0.0, 1.186, 0.0), 0.040, 0.003);
    float dNut = sdHexPrismY(bp - vec3(0.0, 1.044, 0.0), vec2(0.036, 0.017)) - 0.003;
    float dHardware = min(min(dBolt, dSeat), dNut);
    if (dHardware < res.x) res = vec3(dHardware, 1.0, 0.0);
  }

  // 4. Smooth beveled machined collar rings on right side of horizontal pipe (x = 0.72..1.04)
  if (p.x > 0.62 && p.x < 1.12 && length(p.yz) < 0.66) {
    float dCollar1 = sdCylinderX(p - vec3(0.79, 0.0, 0.0), 0.548, 0.072) - 0.006;
    float dCollar2 = sdCylinderX(p - vec3(0.93, 0.0, 0.0), 0.534, 0.062) - 0.006;
    float dGroove = sdTorusX(p - vec3(0.86, 0.0, 0.0), 0.548, 0.009);
    float dMachined = max(min(dCollar1, dCollar2), -dGroove * 0.65);
    if (dMachined < res.x) res = vec3(dMachined, 2.0, 0.0);
  }

  // 5. Rear vertical riser pipe + secondary drum with concave organic TIG fillet weld
  vec3 rp = p - vec3(0.74, 0.0, -0.88);
  if (length(rp.xz) < 0.65) {
    float dRearDrum = sdCylinderX(rp - vec3(0.0, 0.12, 0.0), 0.46, 0.85);
    float dRearRiser = sdCylinderY(rp - vec3(0.0, 1.38, 0.0), 0.245, 0.85);
    float dRearBody = smin(dRearDrum, dRearRiser, 0.065);
    float angR = atan(rp.z, rp.x);
    float weldZone = exp(-pow(abs(dRearDrum - dRearRiser) / 0.022, 2.0));
    dRearBody -= weldZone * (0.0010 * sin(angR * 20.0) + 0.0006 * cos(angR * 13.0));
    if (dRearBody < res.x) res = vec3(dRearBody, 1.0, 0.0);
  }

  // 6. Far-left auxiliary manifold cap for macro bokeh depth
  float dLeftCap = length(p - vec3(-1.18, 0.18, -0.34)) - 0.38;
  if (dLeftCap < res.x) res = vec3(dLeftCap, 0.0, 0.0);

  // 7. CFD streamlines (when uMode == 1)
  if (uMode == 1) {
    vec3 bCenter = vec3(0.0, 0.85, 0.48);
    vec3 bHalf = vec3(1.38, 0.65, 0.46);
    vec3 qBox = abs(p - bCenter) - bHalf;
    float dStreamEnv = min(max(qBox.x, max(qBox.y, qBox.z)), 0.0) + length(max(qBox, 0.0));
    if (dStreamEnv < res.x) {
      for (int l = 0; l < 8; l++) {
        if (l >= uStreamCount) break;
        vec4 pStart = texelFetch(uStreamTex, ivec2(0, l), 0);
        if (abs(p.y - pStart.y) > 0.24) continue;
        for (int s = 0; s < 12; s++) {
          if (s >= uStreamSegs) break;
          vec4 a = texelFetch(uStreamTex, ivec2(s, l), 0);
          vec4 b = texelFetch(uStreamTex, ivec2(s + 1, l), 0);
          float dCap = sdCapsule(p, a.xyz, b.xyz, 0.0068);
          if (dCap < res.x) {
            vec3 pa = p - a.xyz;
            vec3 ba = b.xyz - a.xyz;
            float h = clamp(dot(pa, ba) / max(1e-6, dot(ba, ba)), 0.0, 1.0);
            res = vec3(dCap, 3.0, mix(a.w, b.w, h));
          }
        }
      }
    }
  }

  return res;
}

vec3 calcNormal(vec3 p) {
  const vec2 e = vec2(0.0012, -0.0012);
  return normalize(
    e.xyy * mapScene(p + e.xyy).x +
    e.yyx * mapScene(p + e.yyx).x +
    e.yxy * mapScene(p + e.yxy).x +
    e.xxx * mapScene(p + e.xxx).x
  );
}

float evalTeeScalar(vec3 p) {
  if (p.x > 0.70 && p.y < 0.72) return 0.0;
  if (p.z < -0.52) return 0.0;
  float rXZ = length(p.xz);

  if (uMode == 0) {
    float domeSpot = 0.90 * exp(-((p.x * p.x + p.z * p.z) / (0.28 * 0.28))) * smoothstep(1.17, 1.24, p.y);
    vec3 td = (p - vec3(0.08, 0.22, 0.44)) / vec3(0.36, 0.36, 0.34);
    float teeSpot = 0.96 * exp(-dot(td, td));
    vec3 nd = (p - vec3(0.06, 0.74, 0.28)) / vec3(0.34, 0.32, 0.36);
    float nozzleBand = 0.42 * exp(-dot(nd, nd));
    float flangeRim = 0.24 * smoothstep(1.06, 1.15, p.y) * (1.0 - smoothstep(1.19, 1.24, p.y)) * smoothstep(0.44, 0.56, rXZ);
    return clamp(max(max(domeSpot, teeSpot), max(nozzleBand, flangeRim)), 0.0, 1.0);
  }

  vec3 sd = (p - vec3(-0.22, 0.48, 0.38)) / vec3(0.34, 0.44, 0.32);
  float stagnation = 0.92 * exp(-dot(sd, sd));
  vec3 wd = (p - vec3(0.24, 0.18, 0.40)) / vec3(0.46, 0.30, 0.30);
  float wake = 0.84 * exp(-dot(wd, wd));
  float domeCfd = 0.85 * exp(-(((p.x - 0.05) * (p.x - 0.05) + (p.z + 0.02) * (p.z + 0.02)) / (0.30 * 0.30))) * smoothstep(1.17, 1.24, p.y);
  float flangeRim = 0.26 * smoothstep(1.06, 1.15, p.y) * (1.0 - smoothstep(1.19, 1.24, p.y)) * smoothstep(0.44, 0.56, rXZ);
  return clamp(max(max(stagnation, wake), max(domeCfd, flangeRim)), 0.0, 1.0);
}

// Filmic thermal / anodized stainless palette matching reference photography (no neon RGB)
vec3 sampleFilmicThermalPalette(float t) {
  float s = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.46, 0.44, 0.41);   // 0.00: bare warm 316L steel
  vec3 c1 = vec3(0.048, 0.085, 0.235); // 0.22: deep slate-indigo
  vec3 c2 = vec3(0.078, 0.225, 0.230); // 0.45: muted steel-teal
  vec3 c3 = vec3(0.580, 0.400, 0.095); // 0.68: warm ochre-gold
  vec3 c4 = vec3(0.490, 0.090, 0.035); // 0.86: burnt terracotta-orange
  vec3 c5 = vec3(0.335, 0.035, 0.022); // 1.00: deep crimson-rust

  if (s < 0.22) return mix(c0, c1, s / 0.22);
  if (s < 0.45) return mix(c1, c2, (s - 0.22) / 0.23);
  if (s < 0.68) return mix(c2, c3, (s - 0.45) / 0.23);
  if (s < 0.86) return mix(c3, c4, (s - 0.68) / 0.18);
  return mix(c4, c5, (s - 0.86) / 0.14);
}

vec3 sampleEnv(vec3 dir) {
  float theta = atan(dir.z, dir.x);
  // Dark-field warm photographic softbox studio (deep shadows + crisp directional softboxes)
  float dKey = abs(atan(sin(theta + 0.55), cos(theta + 0.55)));
  float stripKey = smoothstep(0.28, 0.07, dKey) * smoothstep(-0.30, 0.14, dir.y) * (1.0 - smoothstep(0.68, 0.88, dir.y));

  float dFront = abs(atan(sin(theta - 0.90), cos(theta - 0.90)));
  float stripFront = smoothstep(0.24, 0.07, dFront) * smoothstep(-0.15, 0.20, dir.y) * (1.0 - smoothstep(0.62, 0.82, dir.y));

  float dRim = abs(atan(sin(theta - 2.35), cos(theta - 2.35)));
  float stripRim = smoothstep(0.25, 0.06, dRim) * smoothstep(-0.12, 0.22, dir.y);

  float overhead = smoothstep(0.74, 0.92, dir.y);

  vec3 studio = vec3(0.022, 0.021, 0.020);
  studio += vec3(3.6, 3.45, 3.25) * stripKey;
  studio += vec3(0.75, 0.78, 0.84) * stripFront;
  studio += vec3(2.8, 2.95, 3.20) * stripRim;
  studio += vec3(2.5, 2.45, 2.35) * overhead;
  return studio;
}

void buildBasis(vec3 n, out vec3 t, out vec3 b) {
  vec3 up = abs(n.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  t = normalize(cross(up, n));
  b = cross(n, t);
}

// Anisotropic brushed metal micro-normal perturbation using smooth value noise (no periodic sine grid)
float hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float valueNoise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash31(i + vec3(0, 0, 0));
  float n100 = hash31(i + vec3(1, 0, 0));
  float n010 = hash31(i + vec3(0, 1, 0));
  float n110 = hash31(i + vec3(1, 1, 0));
  float n001 = hash31(i + vec3(0, 0, 1));
  float n101 = hash31(i + vec3(1, 0, 1));
  float n011 = hash31(i + vec3(0, 1, 1));
  float n111 = hash31(i + vec3(1, 1, 1));
  float nx00 = mix(n000, n100, f.x);
  float nx10 = mix(n010, n110, f.x);
  float nx01 = mix(n001, n101, f.x);
  float nx11 = mix(n011, n111, f.x);
  float nxy0 = mix(nx00, nx10, f.y);
  float nxy1 = mix(nx01, nx11, f.y);
  return mix(nxy0, nxy1, f.z) * 2.0 - 1.0;
}

vec3 applyBrushedPerturb(vec3 p, vec3 n, float strength) {
  // Subtle satin lathe micro-grain without pixel-level speckle
  float nA = valueNoise3(vec3(p.x * 20.0, p.y * 110.0, p.z * 20.0));
  float nB = valueNoise3(vec3(p.x * 105.0, p.y * 22.0, p.z * 105.0));
  vec3 t, b;
  buildBasis(n, t, b);
  return normalize(n + t * (nA * 0.0022 * strength) + b * (nB * 0.0016 * strength));
}

// Energy-conserving Heitz GGX VNDF sampling
vec3 sampleGGXVNDF(vec3 n, vec3 V, float alpha, inout uint rng) {
  vec3 t, b;
  buildBasis(n, t, b);
  vec3 Vlocal = normalize(vec3(dot(V, t), dot(V, b), max(0.001, dot(V, n))));
  vec3 Vh = normalize(vec3(alpha * Vlocal.x, alpha * Vlocal.y, Vlocal.z));
  float lensq = Vh.x * Vh.x + Vh.y * Vh.y;
  vec3 T1 = lensq > 1e-7 ? vec3(-Vh.y, Vh.x, 0.0) * inversesqrt(lensq) : vec3(1.0, 0.0, 0.0);
  vec3 T2 = cross(Vh, T1);

  float u1 = rand01(rng);
  float u2 = rand01(rng);
  float r = sqrt(u1);
  float phi = TAU * u2;
  float t1 = r * cos(phi);
  float t2 = r * sin(phi);
  float s = 0.5 * (1.0 + Vh.z);
  t2 = (1.0 - s) * sqrt(max(0.0, 1.0 - t1 * t1)) + s * t2;
  vec3 Nh = t1 * T1 + t2 * T2 + sqrt(max(0.0, 1.0 - t1 * t1 - t2 * t2)) * Vh;
  vec3 Hlocal = normalize(vec3(alpha * Nh.x, alpha * Nh.y, max(0.001, Nh.z)));
  return normalize(t * Hlocal.x + b * Hlocal.y + n * Hlocal.z);
}

float smithLambdaGGX(float NoX, float alpha2) {
  float cos2 = max(1e-4, NoX * NoX);
  return 0.5 * (-1.0 + sqrt(1.0 + alpha2 * (1.0 - cos2) / cos2));
}

vec3 fresnelSchlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

// AgX Tone Mapping matching Three.js r187 AgXToneMapping
vec3 agxDefaultContrastApprox(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return + 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}

vec3 agxToneMap(vec3 col) {
  const mat3 agxMat = mat3(
    0.842479062253094, 0.0423282422610123, 0.0423756549057051,
    0.0784335999999992, 0.878468636469772, 0.0784336,
    0.0792237451477643, 0.0791661274605434, 0.879142973793104
  );
  const mat3 agxInvMat = mat3(
    1.19687900512017, -0.0528968517574562, -0.0529716355144438,
    -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
    -0.0990297440797205, -0.0989611768448433, 1.15107367264116
  );
  col = agxMat * col;
  col = clamp(log2(max(col, vec3(1e-6))), -12.47393, 4.026069);
  col = (col - (-12.47393)) / (4.026069 - (-12.47393));
  col = agxDefaultContrastApprox(col);
  col = agxInvMat * col;
  return clamp(col, 0.0, 1.0);
}

void main() {
  uint rng = uint(gl_FragCoord.x) * 747796405u + 2891336453u;
  rng = pcgHash(rng) ^ (uint(gl_FragCoord.y) * 277803737u);
  rng = pcgHash(rng) ^ (uint(uSampleIndex + 1) * 1597334677u);
  pcgHash(rng);

  // Jittered sub-pixel anti-aliasing + thin-lens macro Depth of Field
  vec2 jitter = vec2(rand01(rng), rand01(rng)) - 0.5;
  vec2 ndc = ((gl_FragCoord.xy + jitter) / uResolution) * 2.0 - 1.0;
  float aspect = uResolution.x / uResolution.y;

  vec3 forward = normalize(uCamTarget - uCamPos);
  vec3 right = normalize(cross(forward, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, forward);

  float halfH = tan(uCamFovRad * 0.5);
  vec3 targetDir = normalize(forward + right * (ndc.x * aspect * halfH) + up * (ndc.y * halfH));

  float focusDist = length(uCamTarget - uCamPos);
  float aperture = 0.014;
  float lensAngle = TAU * rand01(rng);
  float lensR = sqrt(rand01(rng)) * aperture;
  vec3 lensOffset = (right * cos(lensAngle) + up * sin(lensAngle)) * lensR;

  vec3 ro = uCamPos + lensOffset;
  vec3 focalPt = uCamPos + targetDir * focusDist;
  vec3 rd = normalize(focalPt - ro);

  vec3 radiance = vec3(0.0);
  vec3 throughput = vec3(1.0);

  for (int bounce = 0; bounce < 4; bounce++) {
    float t = 0.01;
    bool hit = false;
    vec3 hitInfo = vec3(0.0);

    for (int step = 0; step < 120; step++) {
      vec3 p = ro + rd * t;
      hitInfo = mapScene(p);
      if (hitInfo.x < 0.0008) {
        hit = true;
        break;
      }
      t += max(hitInfo.x * 0.80, 0.0005);
      if (t > 12.0) break;
    }

    if (!hit) {
      if (bounce == 0) {
        // Pure deep photographic studio backdrop on primary miss
        radiance += throughput * vec3(0.0);
      } else {
        radiance += throughput * min(sampleEnv(rd), vec3(8.0));
      }
      break;
    }

    vec3 p = ro + rd * t;
    vec3 n = calcNormal(p);
    int matId = int(hitInfo.y + 0.5);

    vec3 albedo = vec3(0.76, 0.74, 0.70);
    float metalness = 0.94;
    float roughness = 0.25;

    if (matId == 0) {
      n = applyBrushedPerturb(p, n, 0.35);
      float sNorm = evalTeeScalar(p);
      vec3 thermalCol = sampleFilmicThermalPalette(sNorm);
      float mask = smoothstep(0.04, 0.24, sNorm) * 0.94;
      albedo = mix(vec3(0.72, 0.70, 0.67), thermalCol, mask);
      // High-metalness heat-tinted stainless steel: specular F0 carries rich anodized hue
      metalness = mix(0.94, 0.80, mask);
      roughness = mix(0.24, 0.28, mask);
    } else if (matId == 1) {
      n = applyBrushedPerturb(p, n, 0.42);
      albedo = vec3(0.74, 0.72, 0.69);
      metalness = 0.95;
      roughness = 0.22;
    } else if (matId == 2) {
      n = applyBrushedPerturb(p, n, 0.28);
      albedo = vec3(0.80, 0.78, 0.75);
      metalness = 0.97;
      roughness = 0.16;
    } else {
      albedo = sampleFilmicThermalPalette(clamp(hitInfo.z, 0.0, 1.0));
      metalness = 0.10;
      roughness = 0.15;
    }

    vec3 V = -rd;
    float NoV = max(dot(n, V), 0.005);
    vec3 F0 = mix(vec3(0.04), albedo, metalness);
    vec3 F = fresnelSchlick(NoV, F0);

    // Direct softbox Next-Event Estimation on primary hit for low-variance silky shading & crisp contact shadows
    if (bounce == 0) {
      vec3 lightJitter = vec3(rand01(rng) - 0.5, rand01(rng) - 0.5, rand01(rng) - 0.5) * 0.26;
      vec3 Ldir = normalize(vec3(-0.72, 0.58, 0.38) + lightJitter);
      float NoLdir = dot(n, Ldir);
      if (NoLdir > 0.0) {
        float st = 0.012;
        float shadow = 1.0;
        for (int sh = 0; sh < 32; sh++) {
          float sd = mapScene(p + n * 0.004 + Ldir * st).x;
          if (sd < 0.001) {
            shadow = 0.0;
            break;
          }
          shadow = min(shadow, 10.0 * sd / max(0.02, st));
          st += max(sd, 0.01);
          if (st > 3.5) break;
        }
        if (shadow > 0.01) {
          vec3 Hdir = normalize(V + Ldir);
          float NoHdir = max(dot(n, Hdir), 0.001);
          float HoVdir = max(dot(Hdir, V), 0.001);
          float alpha = max(0.02, roughness * roughness);
          float a2 = alpha * alpha;
          float denom = (NoHdir * NoHdir * (a2 - 1.0) + 1.0);
          float D = a2 / (PI * denom * denom);
          float G = 1.0 / max(1e-4, 1.0 + smithLambdaGGX(NoV, a2) + smithLambdaGGX(NoLdir, a2));
          vec3 Fdir = fresnelSchlick(HoVdir, F0);
          vec3 specBRDF = (D * G * Fdir) / max(0.001, 4.0 * NoV * NoLdir);
          vec3 diffBRDF = albedo * (1.0 - metalness) * (vec3(1.0) - Fdir) / PI;
          radiance += throughput * shadow * vec3(1.15, 1.10, 1.05) * (diffBRDF + specBRDF) * NoLdir;
        }
      }
    }

    float specProb = clamp(mix(0.20, 0.94, max(F.r, max(F.g, F.b))), 0.14, 0.96);

    if (rand01(rng) < specProb) {
      // Energy-conserving GGX VNDF specular bounce
      float alpha = max(0.015, roughness * roughness);
      vec3 H = sampleGGXVNDF(n, V, alpha, rng);
      vec3 L = reflect(-V, H);
      float NoL = dot(n, L);
      if (NoL <= 0.001) break;
      float HoV = max(dot(H, V), 0.001);
      vec3 Fh = fresnelSchlick(HoV, F0);
      float alpha2 = alpha * alpha;
      float lambdaV = smithLambdaGGX(NoV, alpha2);
      float lambdaL = smithLambdaGGX(NoL, alpha2);
      float G2OverG1 = (1.0 + lambdaV) / max(1e-4, 1.0 + lambdaV + lambdaL);
      vec3 weight = Fh * (G2OverG1 / specProb);
      throughput *= clamp(weight, vec3(0.0), vec3(1.5));
      ro = p + n * 0.0025;
      rd = L;
    } else {
      // Cosine-weighted diffuse lobe (weighted by 1 - F for energy conservation)
      float u1 = rand01(rng);
      float u2 = rand01(rng);
      float r = sqrt(u1);
      float phi = TAU * u2;
      vec3 tB, bB;
      buildBasis(n, tB, bB);
      vec3 L = normalize(tB * (r * cos(phi)) + bB * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u1)));
      vec3 diffColor = albedo * (1.0 - metalness) * (vec3(1.0) - F);
      throughput *= diffColor / max(0.05, 1.0 - specProb);
      ro = p + n * 0.0025;
      rd = L;
    }

    // Russian roulette termination on deep bounces
    if (bounce >= 2) {
      float pSurvive = clamp(max(throughput.r, max(throughput.g, throughput.b)), 0.15, 0.96);
      if (rand01(rng) > pSurvive) break;
      throughput /= pSurvive;
    }
  }

  radiance = min(radiance, vec3(5.5));
  vec3 prev = uSampleIndex == 0 ? vec3(0.0) : texture(uPrevAccum, vUv).rgb;
  float w = 1.0 / float(uSampleIndex + 1);
  vec3 accum = mix(prev, radiance, w);
  gl_FragColor = vec4(accum, 1.0);
}
`;

const ATROUS_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D uSourceTex;
uniform vec2 uResolution;
uniform float uStepSize;

void main() {
  vec2 texel = 1.0 / uResolution;
  vec3 center = texture(uSourceTex, vUv).rgb;
  float centerLum = dot(center, vec3(0.2126, 0.7152, 0.0722));
  if (centerLum < 1e-4) {
    gl_FragColor = vec4(center, 1.0);
    return;
  }

  // First-pass outlier clamp on tight 3x3 neighborhood when uStepSize == 1.0
  vec3 refColor = center;
  if (uStepSize < 1.5) {
    vec3 m1 = vec3(0.0);
    vec3 m2 = vec3(0.0);
    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        vec3 s = texture(uSourceTex, vUv + vec2(float(dx), float(dy)) * texel).rgb;
        m1 += s;
        m2 += s * s;
      }
    }
    vec3 mu = m1 / 9.0;
    vec3 sigma = sqrt(max(vec3(0.0), m2 / 9.0 - mu * mu));
    refColor = clamp(center, mu - 1.25 * sigma, mu + 1.25 * sigma);
  }
  float refLum = dot(refColor, vec3(0.2126, 0.7152, 0.0722));

  // 5x5 B3-spline A-Trous wavelet kernel weights
  float k1d[5];
  k1d[0] = 0.0625;
  k1d[1] = 0.25;
  k1d[2] = 0.375;
  k1d[3] = 0.25;
  k1d[4] = 0.0625;

  float colorDenom = 0.025 + 0.09 * refLum * refLum;
  vec3 sum = vec3(0.0);
  float wSum = 0.0;

  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec3 s = texture(uSourceTex, vUv + vec2(float(dx), float(dy)) * texel * uStepSize).rgb;
      float sLum = dot(s, vec3(0.2126, 0.7152, 0.0722));
      if (sLum < 1e-4) continue;
      vec3 diff = s - refColor;
      float wKernel = k1d[dx + 2] * k1d[dy + 2];
      float wRange = exp(-dot(diff, diff) / colorDenom);
      float w = wKernel * wRange;
      sum += s * w;
      wSum += w;
    }
  }

  gl_FragColor = vec4(wSum > 1e-5 ? (sum / wSum) : refColor, 1.0);
}
`;

const DISPLAY_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D uAccumTex;
uniform vec2 uResolution;
uniform float uExposure;

vec3 agxDefaultContrastApprox(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return + 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}

vec3 agxToneMap(vec3 col) {
  const mat3 agxMat = mat3(
    0.842479062253094, 0.0423282422610123, 0.0423756549057051,
    0.0784335999999992, 0.878468636469772, 0.0784336,
    0.0792237451477643, 0.0791661274605434, 0.879142973793104
  );
  const mat3 agxInvMat = mat3(
    1.19687900512017, -0.0528968517574562, -0.0529716355144438,
    -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
    -0.0990297440797205, -0.0989611768448433, 1.15107367264116
  );
  col = agxMat * col;
  col = clamp(log2(max(col, vec3(1e-6))), -12.47393, 4.026069);
  col = (col - (-12.47393)) / (4.026069 - (-12.47393));
  col = agxDefaultContrastApprox(col);
  col = agxInvMat * col;
  return clamp(col, 0.0, 1.0);
}

// AgX balanced look: rich photographic contrast & deep saturation
vec3 agxPunchyLook(vec3 ldr) {
  vec3 contrast = pow(max(ldr, vec3(0.0)), vec3(1.24));
  float lumaC = dot(contrast, vec3(0.2126, 0.7152, 0.0722));
  return clamp(mix(vec3(lumaC), contrast, 1.24), 0.0, 1.0);
}

void main() {
  vec3 denoised = texture(uAccumTex, vUv).rgb;
  vec3 hdr = denoised * uExposure;
  vec3 ldr = agxPunchyLook(agxToneMap(hdr));
  // Linear -> sRGB encode
  vec3 srgb = pow(ldr, vec3(1.0 / 2.2));
  gl_FragColor = vec4(srgb, 1.0);
}
`;

function buildStreamlineDataTexture(): { texture: THREE.DataTexture; count: number; segs: number } {
  const raw = buildCfdStreamlines();
  // Select 8 evenly distributed streamlines, resampled to 13 points (12 segments) each
  const maxLines = 8;
  const selected: typeof raw = [];
  for (let i = 0; i < maxLines && raw.length > 0; i++) {
    const pickIdx = Math.min(raw.length - 1, Math.floor((i * raw.length) / maxLines));
    selected.push(raw[pickIdx]!);
  }
  const ptsPerLine = 13;
  const data = new Float32Array(ptsPerLine * maxLines * 4);

  for (let l = 0; l < selected.length; l++) {
    const line = selected[l]!;
    for (let s = 0; s < ptsPerLine; s++) {
      const u = s / (ptsPerLine - 1);
      const fIdx = u * (line.points.length - 1);
      const lo = Math.floor(fIdx);
      const hi = Math.min(line.points.length - 1, lo + 1);
      const frac = fIdx - lo;
      const p0 = line.points[lo]!;
      const p1 = line.points[hi]!;
      const s0 = line.scalars[lo]!;
      const s1 = line.scalars[hi]!;
      const idx = (l * ptsPerLine + s) * 4;
      data[idx] = p0.x + (p1.x - p0.x) * frac;
      data[idx + 1] = p0.y + (p1.y - p0.y) * frac;
      data[idx + 2] = p0.z + (p1.z - p0.z) * frac;
      data[idx + 3] = s0 + (s1 - s0) * frac;
    }
  }

  const tex = new THREE.DataTexture(data, ptsPerLine, maxLines, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return { texture: tex, count: selected.length, segs: ptsPerLine - 1 };
}

/**
 * Renders the Flanged Pressure-Vessel Tee-Nozzle CAD + FEA/CFD scene using a
 * Progressive WebGL2 Monte Carlo GPU Path Tracer (4-bounce GGX BRDF, studio HDR
 * softbox reflections, thin-lens depth of field, and AgX tone mapping).
 */
export async function renderProgressivePathTracedDemo(
  container: HTMLElement,
  width: number,
  height: number,
  mode: DemoPhysicsMode,
  samples = 48,
): Promise<{ dispose: () => void; samples: number }> {
  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  container.appendChild(renderer.domElement);

  const hasFloatBuffer = renderer.extensions.has("EXT_color_buffer_float");
  const rtType = hasFloatBuffer ? THREE.FloatType : THREE.HalfFloatType;

  const rtA = new THREE.WebGLRenderTarget(width, height, {
    type: rtType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });
  const rtB = new THREE.WebGLRenderTarget(width, height, {
    type: rtType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });

  const envTex = synthesizeStudioSoftboxHdrTexture(512, 256);
  envTex.wrapS = THREE.RepeatWrapping;
  const lutTex = getColormapLutTexture("turbo");
  const streamData = buildStreamlineDataTexture();

  const ptMaterial = new THREE.ShaderMaterial({
    vertexShader: PATH_TRACER_VERT,
    fragmentShader: PATH_TRACER_FRAG,
    uniforms: {
      uPrevAccum: { value: rtA.texture },
      uEnvMap: { value: envTex },
      uCaeLut: { value: lutTex },
      uStreamTex: { value: streamData.texture },
      uStreamCount: { value: streamData.count },
      uStreamSegs: { value: streamData.segs },
      uResolution: { value: new THREE.Vector2(width, height) },
      uSampleIndex: { value: 0 },
      uMode: { value: mode === "cfd" ? 1 : 0 },
      uCamPos: { value: new THREE.Vector3(...DEMO_CAMERA_POS) },
      uCamTarget: { value: new THREE.Vector3(...DEMO_CAMERA_TARGET) },
      uCamFovRad: { value: (DEMO_CAMERA_FOV_DEG * Math.PI) / 180 },
    },
    depthTest: false,
    depthWrite: false,
  });

  const atrousMaterial = new THREE.ShaderMaterial({
    vertexShader: PATH_TRACER_VERT,
    fragmentShader: ATROUS_FRAG,
    uniforms: {
      uSourceTex: { value: rtA.texture },
      uResolution: { value: new THREE.Vector2(width, height) },
      uStepSize: { value: 1.0 },
    },
    depthTest: false,
    depthWrite: false,
  });

  const displayMaterial = new THREE.ShaderMaterial({
    vertexShader: PATH_TRACER_VERT,
    fragmentShader: DISPLAY_FRAG,
    uniforms: {
      uAccumTex: { value: rtB.texture },
      uResolution: { value: new THREE.Vector2(width, height) },
      uExposure: { value: 0.86 },
    },
    depthTest: false,
    depthWrite: false,
  });

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const ptScene = new THREE.Scene();
  ptScene.add(new THREE.Mesh(quadGeo, ptMaterial));
  const atrousScene = new THREE.Scene();
  atrousScene.add(new THREE.Mesh(quadGeo, atrousMaterial));
  const dispScene = new THREE.Scene();
  dispScene.add(new THREE.Mesh(quadGeo, displayMaterial));
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  let readRt = rtA;
  let writeRt = rtB;

  for (let s = 0; s < samples; s++) {
    ptMaterial.uniforms.uPrevAccum!.value = readRt.texture;
    ptMaterial.uniforms.uSampleIndex!.value = s;
    renderer.setRenderTarget(writeRt);
    renderer.render(ptScene, orthoCam);

    const tmp = readRt;
    readRt = writeRt;
    writeRt = tmp;

    // Flush GPU command queue every 2 samples to prevent Linux Mesa GPU TDR timeout
    if (s % 2 === 1) {
      renderer.getContext().flush();
      await new Promise((r) => setTimeout(r, 8));
    }
  }

  // Gentle 2-pass A-Trous edge-preserving wavelet denoiser (step sizes 1, 2)
  for (const stepSize of [1.0, 2.0]) {
    atrousMaterial.uniforms.uSourceTex!.value = readRt.texture;
    atrousMaterial.uniforms.uStepSize!.value = stepSize;
    renderer.setRenderTarget(writeRt);
    renderer.render(atrousScene, orthoCam);
    const tmp = readRt;
    readRt = writeRt;
    writeRt = tmp;
  }

  displayMaterial.uniforms.uAccumTex!.value = readRt.texture;
  renderer.setRenderTarget(null);
  renderer.render(dispScene, orthoCam);
  renderer.getContext().finish();
  await new Promise((r) => requestAnimationFrame(r));

  return {
    samples,
    dispose: () => {
      quadGeo.dispose();
      ptMaterial.dispose();
      atrousMaterial.dispose();
      displayMaterial.dispose();
      envTex.dispose();
      streamData.texture.dispose();
      rtA.dispose();
      rtB.dispose();
      renderer.dispose();
    },
  };
}
