// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Validated WebGPU WGSL Compute Shaders for Zero-Copy Ensemble Reduction:
 *  1. `ENSEMBLE_STATS_REDUCE_WGSL`: Computes per-(step, var) min, max, mean, and variance across batch_size.
 *  2. `ENSEMBLE_DENSITY_SPLAT_WGSL`: Atomically splats (step, value) trajectories into a 2D density grid.
 *  3. `ENSEMBLE_3D_COV_WGSL`: Computes per-(step, frame) 3D mean and symmetric 3x3 covariance matrix.
 */

export const ENSEMBLE_STATS_REDUCE_WGSL = /* wgsl */ `
struct ReduceParams {
  batch_size: u32,
  num_steps: u32,
  num_vars: u32,
  _pad: u32,
};

@group(0) @binding(0) var<uniform> params: ReduceParams;
@group(0) @binding(1) var<storage, read> trajectories: array<f32>;
@group(0) @binding(2) var<storage, read_write> out_stats: array<vec4<f32>>;

@compute @workgroup_size(64, 1, 1)
fn reduce_stats(@builtin(global_invocation_id) gid: vec3<u32>) {
  let var_idx = gid.x;
  let step_idx = gid.y;
  if (var_idx >= params.num_vars || step_idx >= params.num_steps) {
    return;
  }

  let step_stride = params.num_steps * params.num_vars;
  var vmin: f32 = 1e30;
  var vmax: f32 = -1e30;
  var mean: f32 = 0.0;
  var m2: f32 = 0.0;
  var count: f32 = 0.0;

  for (var b: u32 = 0u; b < params.batch_size; b = b + 1u) {
    let val = trajectories[b * step_stride + step_idx * params.num_vars + var_idx];
    if (val < vmin) { vmin = val; }
    if (val > vmax) { vmax = val; }
    count = count + 1.0;
    let delta = val - mean;
    mean = mean + delta / count;
    let delta2 = val - mean;
    m2 = m2 + delta * delta2;
  }

  let variance = select(0.0, m2 / max(count - 1.0, 1.0), count > 1.0);
  let out_idx = step_idx * params.num_vars + var_idx;
  out_stats[out_idx] = vec4<f32>(vmin, vmax, mean, variance);
}
`;

export const ENSEMBLE_DENSITY_SPLAT_WGSL = /* wgsl */ `
struct DensityParams {
  batch_size: u32,
  num_steps: u32,
  num_vars: u32,
  var_idx: u32,
  grid_w: u32,
  grid_h: u32,
  y_min: f32,
  y_max: f32,
};

@group(0) @binding(0) var<uniform> params: DensityParams;
@group(0) @binding(1) var<storage, read> trajectories: array<f32>;
@group(0) @binding(2) var<storage, read_write> density_grid: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn splat_density(@builtin(global_invocation_id) gid: vec3<u32>) {
  let b = gid.x;
  let step_idx = gid.y;
  if (b >= params.batch_size || step_idx >= params.num_steps) {
    return;
  }

  let step_stride = params.num_steps * params.num_vars;
  let val = trajectories[b * step_stride + step_idx * params.num_vars + params.var_idx];
  let span = max(params.y_max - params.y_min, 1e-6);
  let u = f32(step_idx) / max(f32(params.num_steps - 1u), 1.0);
  let v = clamp((val - params.y_min) / span, 0.0, 1.0);

  let col = min(params.grid_w - 1u, u32(floor(u * f32(params.grid_w - 1u))));
  let row = min(params.grid_h - 1u, u32(floor(v * f32(params.grid_h - 1u))));
  atomicAdd(&density_grid[row * params.grid_w + col], 1u);
}
`;

export const ENSEMBLE_3D_COV_WGSL = /* wgsl */ `
struct Cov3DParams {
  batch_size: u32,
  num_steps: u32,
  num_vars: u32,
  ix: u32,
  iy: u32,
  iz: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: Cov3DParams;
@group(0) @binding(1) var<storage, read> trajectories: array<f32>;
@group(0) @binding(2) var<storage, read_write> out_cov: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn reduce_3d_cov(@builtin(global_invocation_id) gid: vec3<u32>) {
  let step_idx = gid.x;
  if (step_idx >= params.num_steps) {
    return;
  }

  let step_stride = params.num_steps * params.num_vars;
  let inv_n = 1.0 / max(f32(params.batch_size), 1.0);
  var sx: f32 = 0.0;
  var sy: f32 = 0.0;
  var sz: f32 = 0.0;

  for (var b: u32 = 0u; b < params.batch_size; b = b + 1u) {
    let base = b * step_stride + step_idx * params.num_vars;
    sx = sx + trajectories[base + params.ix];
    sy = sy + trajectories[base + params.iy];
    sz = sz + trajectories[base + params.iz];
  }

  let mx = sx * inv_n;
  let my = sy * inv_n;
  let mz = sz * inv_n;

  var cxx: f32 = 0.0;
  var cxy: f32 = 0.0;
  var cxz: f32 = 0.0;
  var cyy: f32 = 0.0;
  var cyz: f32 = 0.0;
  var czz: f32 = 0.0;

  for (var b: u32 = 0u; b < params.batch_size; b = b + 1u) {
    let base = b * step_stride + step_idx * params.num_vars;
    let dx = trajectories[base + params.ix] - mx;
    let dy = trajectories[base + params.iy] - my;
    let dz = trajectories[base + params.iz] - mz;
    cxx = cxx + dx * dx;
    cxy = cxy + dx * dy;
    cxz = cxz + dx * dz;
    cyy = cyy + dy * dy;
    cyz = cyz + dy * dz;
    czz = czz + dz * dz;
  }

  let denom = max(f32(params.batch_size) - 1.0, 1.0);
  let out_base = step_idx * 9u;
  out_cov[out_base + 0u] = mx;
  out_cov[out_base + 1u] = my;
  out_cov[out_base + 2u] = mz;
  out_cov[out_base + 3u] = cxx / denom;
  out_cov[out_base + 4u] = cxy / denom;
  out_cov[out_base + 5u] = cxz / denom;
  out_cov[out_base + 6u] = cyy / denom;
  out_cov[out_base + 7u] = cyz / denom;
  out_cov[out_base + 8u] = czz / denom;
}
`;

export function validateEnsembleWgslSource(source: string): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!source.includes("@compute")) errors.push("Missing @compute entry point");
  if (!source.includes("@workgroup_size")) errors.push("Missing @workgroup_size attribute");
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth < 0) {
        errors.push("Unbalanced closing brace");
        break;
      }
    }
  }
  if (depth !== 0) errors.push("Unbalanced braces");
  return { valid: errors.length === 0, errors };
}
