// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript textured fragment shader -> compiles to SPIR-V & WGSL.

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

@fragment
export function main(): void {
  let u: f32 = gfx_in_uv_x();
  let v: f32 = gfx_in_uv_y();
  let tr: f32 = gfx_sample_r(u, v);
  let tg: f32 = gfx_sample_g(u, v);
  let tb: f32 = gfx_sample_b(u, v);
  let ta: f32 = gfx_sample_a(u, v);

  gfx_out_color(
    gfx_in_color_r() * tr,
    gfx_in_color_g() * tg,
    gfx_in_color_b() * tb,
    gfx_in_color_a() * ta
  );
}
