// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable ModelScript animated water fragment shader -> SPIR-V & WGSL.
// Uses UBO time (51), camPos (48..50), lightDir (52..54) for wave ripples, Fresnel sky reflection & teal tint.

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

function sinApprox(x: f32): f32 {
  let twoPi: f32 = 6.283185 as f32;
  let invTwoPi: f32 = 0.159155 as f32;
  let pi: f32 = 3.141593 as f32;
  let w: f32 = x - floorApprox(x * invTwoPi) * twoPi;
  if (w > pi) {
    w = w - twoPi;
  }
  let absW: f32 = w;
  if (absW < (0.0 as f32)) {
    absW = -absW;
  }
  let y: f32 = (1.273240 as f32) * w - (0.405285 as f32) * w * absW;
  let absY: f32 = y;
  if (absY < (0.0 as f32)) {
    absY = -absY;
  }
  return (0.225 as f32) * (y * absY - y) + y;
}

function cosApprox(x: f32): f32 {
  return sinApprox(x + (1.570796 as f32));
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
  let time: f32 = gfx_ubo_f32(51);

  let w1: f32 = sinApprox(u * (18.0 as f32) + time * (2.2 as f32)) * cosApprox(v * (14.0 as f32) - time * (1.6 as f32));
  let w2: f32 = sinApprox((u + v) * (26.0 as f32) - time * (3.1 as f32));

  let nx: f32 = gfx_in_normal_x() + w1 * (0.14 as f32) + w2 * (0.08 as f32);
  let ny: f32 = gfx_in_normal_y();
  let nz: f32 = gfx_in_normal_z() + w2 * (0.14 as f32) - w1 * (0.08 as f32);
  let nLen: f32 = sqrtApprox(nx * nx + ny * ny + nz * nz);
  if (nLen > (0.0001 as f32)) {
    let invN: f32 = (1.0 as f32) / nLen;
    nx = nx * invN;
    ny = ny * invN;
    nz = nz * invN;
  } else {
    nx = 0.0 as f32;
    ny = 1.0 as f32;
    nz = 0.0 as f32;
  }

  let vx: f32 = gfx_ubo_f32(48);
  let vy: f32 = gfx_ubo_f32(49);
  let vz: f32 = gfx_ubo_f32(50);
  let vLen: f32 = sqrtApprox(vx * vx + vy * vy + vz * vz);
  if (vLen > (0.0001 as f32)) {
    let invV: f32 = (1.0 as f32) / vLen;
    vx = vx * invV;
    vy = vy * invV;
    vz = vz * invV;
  } else {
    vx = 0.0 as f32;
    vy = 0.350000 as f32;
    vz = 0.936750 as f32;
  }

  let lx: f32 = gfx_ubo_f32(52);
  let ly: f32 = gfx_ubo_f32(53);
  let lz: f32 = gfx_ubo_f32(54);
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

  let ndotv: f32 = nx * vx + ny * vy + nz * vz;
  if (ndotv < (0.0 as f32)) {
    ndotv = -ndotv;
  }
  ndotv = clamp01(ndotv);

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
  let ndoth: f32 = clamp01(nx * hx + ny * hy + nz * hz);
  let s2: f32 = ndoth * ndoth;
  let s4: f32 = s2 * s2;
  let s16: f32 = s4 * s4 * s4 * s4;
  let sunGlint: f32 = s16 * s16;

  // Schlick Fresnel for water (F0 = 0.02) + sky reflection
  let fresnel: f32 = (0.02 as f32) + (0.98 as f32) * pow5((1.0 as f32) - ndotv);
  let ry: f32 = clamp01(((2.0 as f32) * ndotv * ny - vy) * (0.5 as f32) + (0.5 as f32));
  let skyR: f32 = (0.24 as f32) + (0.28 as f32) * ry;
  let skyG: f32 = (0.52 as f32) + (0.26 as f32) * ry;
  let skyB: f32 = (0.76 as f32) + (0.22 as f32) * ry;

  // Translucent teal water tint + subtle caustic ripple highlight
  let caustic: f32 = ((0.5 as f32) + (0.5 as f32) * w1) * (0.08 as f32);
  let waterR: f32 = clamp01(gfx_in_color_r() * (0.04 as f32) + caustic);
  let waterG: f32 = clamp01(gfx_in_color_g() * (0.42 as f32) + caustic * (1.2 as f32));
  let waterB: f32 = clamp01(gfx_in_color_b() * (0.48 as f32) + caustic * (1.4 as f32));

  let invF: f32 = (1.0 as f32) - fresnel;
  let outR: f32 = clamp01(waterR * invF + skyR * fresnel + sunGlint * (0.90 as f32));
  let outG: f32 = clamp01(waterG * invF + skyG * fresnel + sunGlint * (0.95 as f32));
  let outB: f32 = clamp01(waterB * invF + skyB * fresnel + sunGlint);
  let outA: f32 = clamp01(((0.62 as f32) + fresnel * (0.33 as f32)) * gfx_in_color_a());

  gfx_out_color(outR, outG, outB, outA);
}
