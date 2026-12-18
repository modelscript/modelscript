// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript vertex shader -> compiles to SPIR-V & WGSL.

@external("gfx", "gfx_in_pos_x")
declare function gfx_in_pos_x(): f32;
@external("gfx", "gfx_in_pos_y")
declare function gfx_in_pos_y(): f32;
@external("gfx", "gfx_in_pos_z")
declare function gfx_in_pos_z(): f32;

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

@external("gfx", "gfx_out_pos")
declare function gfx_out_pos(x: f32, y: f32, z: f32, w: f32): void;
@external("gfx", "gfx_out_color")
declare function gfx_out_color(r: f32, g: f32, b: f32, a: f32): void;

@vertex
export function main(): void {
  let x: f32 = gfx_in_pos_x();
  let y: f32 = gfx_in_pos_y();
  let z: f32 = gfx_in_pos_z();

  // Column-major 4x4 MVP matrix stored in UBO[0..15]
  let cx: f32 = gfx_ubo_f32(0) * x + gfx_ubo_f32(4) * y + gfx_ubo_f32(8) * z + gfx_ubo_f32(12);
  let cy: f32 = gfx_ubo_f32(1) * x + gfx_ubo_f32(5) * y + gfx_ubo_f32(9) * z + gfx_ubo_f32(13);
  let cz: f32 = gfx_ubo_f32(2) * x + gfx_ubo_f32(6) * y + gfx_ubo_f32(10) * z + gfx_ubo_f32(14);
  let cw: f32 = gfx_ubo_f32(3) * x + gfx_ubo_f32(7) * y + gfx_ubo_f32(11) * z + gfx_ubo_f32(15);

  gfx_out_pos(cx, cy, cz, cw);
  gfx_out_color(gfx_in_color_r(), gfx_in_color_g(), gfx_in_color_b(), gfx_in_color_a());
}
