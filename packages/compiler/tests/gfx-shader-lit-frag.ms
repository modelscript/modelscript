// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript lit+UV fragment shader (directional Lambertian lighting) -> SPIR-V & WGSL.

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

@fragment
export fn main(): void {
  let nx: f32 = gfx_in_normal_x();
  let ny: f32 = gfx_in_normal_y();
  let nz: f32 = gfx_in_normal_z();

  let lx: f32 = gfx_ubo_f32(16);
  let ly: f32 = gfx_ubo_f32(17);
  let lz: f32 = gfx_ubo_f32(18);
  let amb: f32 = gfx_ubo_f32(19);

  let ndotl: f32 = nx * lx + ny * ly + nz * lz;
  if (ndotl < (0.0 as f32)) {
    ndotl = 0.0 as f32;
  }
  let shade: f32 = amb + ((1.0 as f32) - amb) * ndotl;
  if (shade > (1.0 as f32)) {
    shade = 1.0 as f32;
  }

  let _u: f32 = gfx_in_uv_x();
  let _v: f32 = gfx_in_uv_y();
  let checker: f32 = 1.0 as f32;
  if ((_u < (0.0 as f32)) && (_v < (0.0 as f32))) {
    checker = 0.9 as f32;
  }

  gfx_out_color(
    gfx_in_color_r() * shade * checker,
    gfx_in_color_g() * shade * checker,
    gfx_in_color_b() * shade * checker,
    gfx_in_color_a()
  );
}
