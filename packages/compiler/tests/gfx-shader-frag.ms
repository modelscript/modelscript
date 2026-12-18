// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript fragment shader -> compiles to SPIR-V & WGSL.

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

@fragment
export function main(): void {
  gfx_out_color(gfx_in_color_r(), gfx_in_color_g(), gfx_in_color_b(), gfx_in_color_a());
}
