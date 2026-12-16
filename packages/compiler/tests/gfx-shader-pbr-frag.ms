// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript Cook-Torrance/GGX PBR + procedural shadow fragment shader -> SPIR-V & WGSL.

@external("gfx", "gfx_in_color_r")
declare function gfx_in_color_r(): f32;
@external("gfx", "gfx_in_color_g")
declare function gfx_in_color_g(): f32;
@external("gfx", "gfx_in_color_b")
declare function gfx_in_color_b(): f32;
@external("gfx", "gfx_in_color_a")
declare function gfx_in_color_a(): f32;

@external("gfx", "gfx_in_normal_x")
declare function gfx_in_normal_x(): f32;
@external("gfx", "gfx_in_normal_y")
declare function gfx_in_normal_y(): f32;
@external("gfx", "gfx_in_normal_z")
declare function gfx_in_normal_z(): f32;

@external("gfx", "gfx_in_uv_x")
declare function gfx_in_uv_x(): f32;
@external("gfx", "gfx_in_uv_y")
declare function gfx_in_uv_y(): f32;

@external("gfx", "gfx_ubo_f32")
declare function gfx_ubo_f32(idx: i32): f32;

@external("gfx", "gfx_sample_r")
declare function gfx_sample_r(u: f32, v: f32): f32;
@external("gfx", "gfx_sample_g")
declare function gfx_sample_g(u: f32, v: f32): f32;
@external("gfx", "gfx_sample_b")
declare function gfx_sample_b(u: f32, v: f32): f32;
@external("gfx", "gfx_sample_a")
declare function gfx_sample_a(u: f32, v: f32): f32;

@external("gfx", "gfx_out_color")
declare function gfx_out_color(r: f32, g: f32, b: f32, a: f32): void;

function clamp01(x: f32): f32 {
  if (x < (0.0 as f32)) {
    return 0.0 as f32;
  }
  if (x > (1.0 as f32)) {
    return 1.0 as f32;
  }
  return x;
}

function pow5(x: f32): f32 {
  let x2: f32 = x * x;
  return x2 * x2 * x;
}

function sqrtApprox(x: f32): f32 {
  if (x <= (0.0 as f32)) {
    return 0.0 as f32;
  }
  let g: f32 = x * (0.5 as f32) + (0.5 as f32);
  let i: i32 = 0;
  while (i < 5) {
    g = (0.5 as f32) * (g + x / g);
    i = i + 1;
  }
  return g;
}

@fragment
export fn main(): void {
  let u: f32 = gfx_in_uv_x();
  let v: f32 = gfx_in_uv_y();

  let albR: f32 = gfx_in_color_r() * gfx_sample_r(u, v);
  let albG: f32 = gfx_in_color_g() * gfx_sample_g(u, v);
  let albB: f32 = gfx_in_color_b() * gfx_sample_b(u, v);
  let albA: f32 = gfx_in_color_a() * gfx_sample_a(u, v);

  let nx: f32 = gfx_in_normal_x();
  let ny: f32 = gfx_in_normal_y();
  let nz: f32 = gfx_in_normal_z();
  let nLen: f32 = sqrtApprox(nx * nx + ny * ny + nz * nz);
  if (nLen > (0.0001 as f32)) {
    let invN: f32 = (1.0 as f32) / nLen;
    nx = nx * invN;
    ny = ny * invN;
    nz = nz * invN;
  } else {
    nx = 0.0 as f32;
    ny = 0.0 as f32;
    nz = 1.0 as f32;
  }

  let lx: f32 = gfx_ubo_f32(16);
  let ly: f32 = gfx_ubo_f32(17);
  let lz: f32 = gfx_ubo_f32(18);
  let amb: f32 = gfx_ubo_f32(19);
  let lLen: f32 = sqrtApprox(lx * lx + ly * ly + lz * lz);
  if (lLen > (0.0001 as f32)) {
    let invL: f32 = (1.0 as f32) / lLen;
    lx = lx * invL;
    ly = ly * invL;
    lz = lz * invL;
  } else {
    lx = 0.577350 as f32;
    ly = 0.577350 as f32;
    lz = 0.577350 as f32;
  }

  let vx: f32 = 0.0 as f32;
  let vy: f32 = 0.196116 as f32;
  let vz: f32 = 0.980581 as f32;

  let hx: f32 = lx + vx;
  let hy: f32 = ly + vy;
  let hz: f32 = lz + vz;
  let hLen: f32 = sqrtApprox(hx * hx + hy * hy + hz * hz);
  if (hLen > (0.0001 as f32)) {
    let invH: f32 = (1.0 as f32) / hLen;
    hx = hx * invH;
    hy = hy * invH;
    hz = hz * invH;
  }

  let ndotl: f32 = clamp01(nx * lx + ny * ly + nz * lz);
  let ndotv: f32 = clamp01(nx * vx + ny * vy + nz * vz);
  if (ndotv < (0.001 as f32)) {
    ndotv = 0.001 as f32;
  }
  let ndoth: f32 = clamp01(nx * hx + ny * hy + nz * hz);
  let vdoth: f32 = clamp01(vx * hx + vy * hy + vz * hz);

  let metallic: f32 = clamp01(gfx_ubo_f32(20));
  let roughness: f32 = clamp01(gfx_ubo_f32(21));
  if (roughness < (0.08 as f32)) {
    roughness = 0.35 as f32;
  }

  // Schlick Fresnel: F0 + (1 - F0) * (1 - VdotH)^5
  let dielec: f32 = (0.04 as f32) * ((1.0 as f32) - metallic);
  let f0R: f32 = dielec + albR * metallic;
  let f0G: f32 = dielec + albG * metallic;
  let f0B: f32 = dielec + albB * metallic;
  let fresFactor: f32 = pow5((1.0 as f32) - vdoth);
  let fR: f32 = f0R + ((1.0 as f32) - f0R) * fresFactor;
  let fG: f32 = f0G + ((1.0 as f32) - f0G) * fresFactor;
  let fB: f32 = f0B + ((1.0 as f32) - f0B) * fresFactor;

  // GGX normal distribution + Smith geometry
  let a: f32 = roughness * roughness;
  let a2: f32 = a * a;
  let denomPart: f32 = ndoth * ndoth * (a2 - (1.0 as f32)) + (1.0 as f32);
  let pi: f32 = 3.141593 as f32;
  let ndf: f32 = a2 / (pi * denomPart * denomPart + (0.0001 as f32));

  let rp1: f32 = roughness + (1.0 as f32);
  let k: f32 = (rp1 * rp1) / (8.0 as f32);
  let gV: f32 = ndotv / (ndotv * ((1.0 as f32) - k) + k);
  let gL: f32 = ndotl / (ndotl * ((1.0 as f32) - k) + k);
  let vis: f32 = (ndf * gV * gL) / ((4.0 as f32) * ndotv * ndotl + (0.001 as f32));

  // Soft procedural shadow factor from light direction & surface UV
  let shadowSlope: f32 = clamp01((ndotl - (0.05 as f32)) * (2.5 as f32));
  let uvBias: f32 = (0.85 as f32) + (0.15 as f32) * clamp01(u * lx + v * ly + (0.5 as f32));
  let shadow: f32 = (0.20 as f32) + (0.80 as f32) * shadowSlope * uvBias;

  let invPi: f32 = 0.318310 as f32;
  let kdScale: f32 = (1.0 as f32) - metallic;
  let diffR: f32 = ((1.0 as f32) - fR) * kdScale * albR * invPi;
  let diffG: f32 = ((1.0 as f32) - fG) * kdScale * albG * invPi;
  let diffB: f32 = ((1.0 as f32) - fB) * kdScale * albB * invPi;

  let outR: f32 = clamp01(amb * albR + (diffR + fR * vis) * ndotl * shadow);
  let outG: f32 = clamp01(amb * albG + (diffG + fG * vis) * ndotl * shadow);
  let outB: f32 = clamp01(amb * albB + (diffB + fB * vis) * ndotl * shadow);

  gfx_out_color(outR, outG, outB, albA);
}
