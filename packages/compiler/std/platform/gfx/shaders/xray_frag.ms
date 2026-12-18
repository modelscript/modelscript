// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript X-Ray blueprint fragment shader -> SPIR-V & WGSL.
// Translucent cyan blueprint grid from UV + Fresnel edge highlight (ubo[58] = xrayFactor).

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

@external("gfx", "gfx_out_color")
declare function gfx_out_color(r: f32, g: f32, b: f32, a: f32): void;

function clamp01(x: f32): f32 {
  if (x < (0.0f32)) {
    return 0.0f32;
  }
  if (x > (1.0f32)) {
    return 1.0f32;
  }
  return x;
}

function floorApprox(x: f32): f32 {
  let t: i32 = x as i32;
  let tf: f32 = t as f32;
  if (tf > x) {
    return (t - 1) as f32;
  }
  return tf;
}

function fractApprox(x: f32): f32 {
  return x - floorApprox(x);
}

function sqrtApprox(x: f32): f32 {
  if (x <= (0.0f32)) {
    return 0.0f32;
  }
  let g: f32 = x * (0.5f32) + (0.5f32);
  let i: i32 = 0;
  while (i < 5) {
    g = (0.5f32) * (g + x / g);
    i = i + 1;
  }
  return g;
}

@fragment
export function main(): void {
  let u: f32 = gfx_in_uv_x();
  let v: f32 = gfx_in_uv_y();

  let nx: f32 = gfx_in_normal_x();
  let ny: f32 = gfx_in_normal_y();
  let nz: f32 = gfx_in_normal_z();
  let nLen: f32 = sqrtApprox(nx * nx + ny * ny + nz * nz);
  if (nLen > (0.0001f32)) {
    let invN: f32 = (1.0f32) / nLen;
    nx = nx * invN;
    ny = ny * invN;
    nz = nz * invN;
  } else {
    nx = 0.0f32;
    ny = 0.0f32;
    nz = 1.0f32;
  }

  let vx: f32 = gfx_ubo_f32(48);
  let vy: f32 = gfx_ubo_f32(49);
  let vz: f32 = gfx_ubo_f32(50);
  let vLen: f32 = sqrtApprox(vx * vx + vy * vy + vz * vz);
  if (vLen > (0.0001f32)) {
    let invV: f32 = (1.0f32) / vLen;
    vx = vx * invV;
    vy = vy * invV;
    vz = vz * invV;
  } else {
    vx = 0.0f32;
    vy = 0.196116f32;
    vz = 0.980581f32;
  }

  let ndotv: f32 = nx * vx + ny * vy + nz * vz;
  if (ndotv < (0.0f32)) {
    ndotv = -ndotv;
  }
  ndotv = clamp01(ndotv);
  let rim: f32 = (1.0f32) - ndotv;
  let fresnel: f32 = rim * rim * ((0.40f32) + (0.60f32) * rim);

  // Blueprint grid from UV
  let gx: f32 = fractApprox(u * (16.0f32));
  let gy: f32 = fractApprox(v * (16.0f32));
  let grid: f32 = 0.0f32;
  if (gx < (0.07f32) || gx > (0.93f32) || gy < (0.07f32) || gy > (0.93f32)) {
    grid = 1.0f32;
  }

  let factor: f32 = gfx_ubo_f32(58);
  if (factor <= (0.01f32)) {
    factor = 1.0f32;
  }

  let outR: f32 = clamp01(((0.06f32) + grid * (0.20f32) + fresnel * (0.42f32)) * ((0.5f32) + (0.5f32) * gfx_in_color_r()));
  let outG: f32 = clamp01((0.58f32) + grid * (0.34f32) + fresnel * (0.40f32));
  let outB: f32 = clamp01((0.82f32) + grid * (0.18f32) + fresnel * (0.18f32));
  let outA: f32 = clamp01(((0.18f32) + grid * (0.42f32) + fresnel * (0.65f32)) * factor * gfx_in_color_a());

  gfx_out_color(outR, outG, outB, outA);
}
