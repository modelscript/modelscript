// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript shadow map vertex shader -> SPIR-V & WGSL.
// Transforms vertex by LightViewProj mat4 (UBO 32..47) and outputs depth in color.

@external("gfx", "gfx_in_pos_x")
declare function gfx_in_pos_x(): f32;
@external("gfx", "gfx_in_pos_y")
declare function gfx_in_pos_y(): f32;
@external("gfx", "gfx_in_pos_z")
declare function gfx_in_pos_z(): f32;

@external("gfx", "gfx_in_color_a")
declare function gfx_in_color_a(): f32;

@external("gfx", "gfx_ubo_f32")
declare function gfx_ubo_f32(idx: i32): f32;

@external("gfx", "gfx_out_pos")
declare function gfx_out_pos(x: f32, y: f32, z: f32, w: f32): void;
@external("gfx", "gfx_out_color")
declare function gfx_out_color(r: f32, g: f32, b: f32, a: f32): void;

@vertex
export fn main(): void {
  let x: f32 = gfx_in_pos_x();
  let y: f32 = gfx_in_pos_y();
  let z: f32 = gfx_in_pos_z();

  let cx: f32 = gfx_ubo_f32(32) * x + gfx_ubo_f32(36) * y + gfx_ubo_f32(40) * z + gfx_ubo_f32(44);
  let cy: f32 = gfx_ubo_f32(33) * x + gfx_ubo_f32(37) * y + gfx_ubo_f32(41) * z + gfx_ubo_f32(45);
  let cz: f32 = gfx_ubo_f32(34) * x + gfx_ubo_f32(38) * y + gfx_ubo_f32(42) * z + gfx_ubo_f32(46);
  let cw: f32 = gfx_ubo_f32(35) * x + gfx_ubo_f32(39) * y + gfx_ubo_f32(43) * z + gfx_ubo_f32(47);

  let d: f32 = cz;
  if (cw > (0.0001 as f32) || cw < (-0.0001 as f32)) {
    d = cz / cw;
  }
  if (d < (0.0 as f32)) {
    d = 0.0 as f32;
  }
  if (d > (1.0 as f32)) {
    d = 1.0 as f32;
  }

  let _a: f32 = gfx_in_color_a();
  gfx_out_pos(cx, cy, cz, cw);
  gfx_out_color(d, d, d, 1.0 as f32);
}
