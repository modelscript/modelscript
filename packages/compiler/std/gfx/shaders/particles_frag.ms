// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript flow particles fragment shader -> SPIR-V & WGSL.
// Glowing cyan/white directional flow pulses animated along UV u using time (51) and flowSpeed (58).

@external("gfx", "gfx_in_color_r")
declare function gfx_in_color_r(): f32;
@external("gfx", "gfx_in_color_g")
declare function gfx_in_color_g(): f32;
@external("gfx", "gfx_in_color_b")
declare function gfx_in_color_b(): f32;
@external("gfx", "gfx_in_color_a")
declare function gfx_in_color_a(): f32;

@external("gfx", "gfx_in_uv_x")
declare function gfx_in_uv_x(): f32;
@external("gfx", "gfx_in_uv_y")
declare function gfx_in_uv_y(): f32;

@external("gfx", "gfx_ubo_f32")
declare function gfx_ubo_f32(idx: i32): f32;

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

@fragment
export fn main(): void {
  let u: f32 = gfx_in_uv_x();
  let v: f32 = gfx_in_uv_y();
  let time: f32 = gfx_ubo_f32(51);
  let flowSpeed: f32 = gfx_ubo_f32(58);
  if (flowSpeed > (-0.0001 as f32) && flowSpeed < (0.0001 as f32)) {
    flowSpeed = 1.0 as f32;
  }

  let phase: f32 = fractApprox(u * (3.0 as f32) - time * flowSpeed);
  let p2: f32 = phase * phase;
  let pulse: f32 = p2 * p2;

  let dv: f32 = (v - (0.5 as f32)) * (2.0 as f32);
  let core: f32 = clamp01((1.0 as f32) - dv * dv);

  let hot: f32 = pulse * core;
  let outR: f32 = clamp01(((0.08 as f32) + hot * (0.92 as f32)) * gfx_in_color_r());
  let outG: f32 = clamp01(((0.78 as f32) + hot * (0.22 as f32)) * gfx_in_color_g());
  let outB: f32 = clamp01((1.0 as f32) * gfx_in_color_b());
  let outA: f32 = clamp01(((0.20 as f32) + (0.80 as f32) * pulse) * ((0.35 as f32) + (0.65 as f32) * core) * gfx_in_color_a());

  gfx_out_color(outR, outG, outB, outA);
}
