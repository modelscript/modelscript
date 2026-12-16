// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript GPU picking fragment shader -> SPIR-V & WGSL.
// Encodes integer entityId = gfx_ubo_f32(60) into RGB channels (r, g, b, a = 1.0).

@external("gfx", "gfx_in_color_r")
declare function gfx_in_color_r(): f32;
@external("gfx", "gfx_in_color_g")
declare function gfx_in_color_g(): f32;
@external("gfx", "gfx_in_color_b")
declare function gfx_in_color_b(): f32;
@external("gfx", "gfx_in_color_a")
declare function gfx_in_color_a(): f32;

@external("gfx", "gfx_ubo_f32")
declare function gfx_ubo_f32(idx: i32): f32;

@external("gfx", "gfx_out_color")
declare function gfx_out_color(r: f32, g: f32, b: f32, a: f32): void;

@fragment
export fn main(): void {
  let _unusedA: f32 = gfx_in_color_a();
  let rawId: f32 = gfx_ubo_f32(60);
  let id: i32 = (rawId + (0.5 as f32)) as i32;
  if (id < 0) {
    id = 0;
  }

  let q1: i32 = id / 256;
  let rInt: i32 = id - q1 * 256;
  let q2: i32 = q1 / 256;
  let gInt: i32 = q1 - q2 * 256;
  let q3: i32 = q2 / 256;
  let bInt: i32 = q2 - q3 * 256;

  let inv255: f32 = (1.0 as f32) / (255.0 as f32);
  let r: f32 = (rInt as f32) * inv255;
  let g: f32 = (gInt as f32) * inv255;
  let b: f32 = (bInt as f32) * inv255;

  gfx_out_color(r, g, b, 1.0 as f32);
}
