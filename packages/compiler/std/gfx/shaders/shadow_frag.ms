// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript shadow map fragment shader -> SPIR-V & WGSL.
// Outputs depth-encoded color from shadow_vert.ms.

@external("gfx", "gfx_in_color_r")
declare function gfx_in_color_r(): f32;
@external("gfx", "gfx_in_color_g")
declare function gfx_in_color_g(): f32;
@external("gfx", "gfx_in_color_b")
declare function gfx_in_color_b(): f32;
@external("gfx", "gfx_in_color_a")
declare function gfx_in_color_a(): f32;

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

@fragment
export fn main(): void {
  let d: f32 = clamp01(gfx_in_color_r());
  let _g: f32 = gfx_in_color_g();
  let _b: f32 = gfx_in_color_b();
  let _a: f32 = gfx_in_color_a();
  gfx_out_color(d, d, d, 1.0 as f32);
}
