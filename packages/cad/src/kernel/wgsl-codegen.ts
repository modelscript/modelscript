// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — WebGPU WGSL Compiler for AssemblyScript SDF Tapes.
 *
 * Compiles the SoA SDF expression tape directly into standalone WGSL modules:
 *   1. `evalSdfWgsl`: `eval_sdf(p: vec3<f32>) -> SdfHit` reading live `sdf_params`
 *   2. `raymarchFragmentWgsl`: real-time sphere-tracing fragment shader with
 *      studio lighting and per-pixel provenance ID output (`@location(1)`)
 *   3. `computeGridWgsl`: `@compute` voxel grid evaluator for GPU meshing
 */

import type { SdfNodeId, SdfTapeBuilder } from "./sdf-tape.js";

const OP_CONST = 0;
const OP_PARAM = 1;
const OP_X = 2;
const OP_Y = 3;
const OP_Z = 4;
const OP_NEG = 10;
const OP_ABS = 11;
const OP_SQRT = 12;
const OP_SQUARE = 13;
const OP_SIN = 14;
const OP_COS = 15;
const OP_ADD = 20;
const OP_SUB = 21;
const OP_MUL = 22;
const OP_DIV = 23;
const OP_MIN = 24;
const OP_MAX = 25;
const OP_SMIN = 30;
const OP_SMAX = 31;

export interface WgslCodegenOptions {
  readonly maxRaySteps?: number | undefined;
  readonly hitEpsilon?: number | undefined;
  readonly maxRayDist?: number | undefined;
  readonly workgroupSize?: readonly [number, number, number] | undefined;
}

export interface WgslShaderBundle {
  readonly evalSdfWgsl: string;
  readonly raymarchFragmentWgsl: string;
  readonly computeGridWgsl: string;
  readonly paramLayout: readonly string[];
  readonly nodeCount: number;
}

function formatF32(v: number): string {
  if (!Number.isFinite(v)) return "0.0";
  const s = v.toString();
  if (s.includes(".") || s.includes("e") || s.includes("E")) {
    return s;
  }
  return `${s}.0`;
}

function buildEvalSdfModule(builder: SdfTapeBuilder, root: SdfNodeId): { code: string; nodeCount: number } {
  const { wasm } = builder;
  const maxNode = root.id;
  const lines: string[] = [
    "struct SdfHit {",
    "  dist: f32,",
    "  prov: u32,",
    "};",
    "",
    "@group(0) @binding(0) var<storage, read> sdf_params: array<f32>;",
    "",
    "fn sdf_smin(a: SdfHit, b: SdfHit, k: f32) -> SdfHit {",
    "  let pick_a = a.dist <= b.dist;",
    "  let pa = select(b.prov, a.prov, a.prov != 0u);",
    "  let pb = select(a.prov, b.prov, b.prov != 0u);",
    "  let prov = select(pb, pa, pick_a);",
    "  if (k <= 1e-6) {",
    "    return SdfHit(min(a.dist, b.dist), prov);",
    "  }",
    "  let h = clamp(0.5 + 0.5 * (b.dist - a.dist) / k, 0.0, 1.0);",
    "  let d = mix(b.dist, a.dist, h) - k * h * (1.0 - h);",
    "  return SdfHit(d, prov);",
    "}",
    "",
    "fn sdf_smax(a: SdfHit, b: SdfHit, k: f32) -> SdfHit {",
    "  let pick_a = a.dist >= b.dist;",
    "  let pa = select(b.prov, a.prov, a.prov != 0u);",
    "  let pb = select(a.prov, b.prov, b.prov != 0u);",
    "  let prov = select(pb, pa, pick_a);",
    "  if (k <= 1e-6) {",
    "    return SdfHit(max(a.dist, b.dist), prov);",
    "  }",
    "  let h = clamp(0.5 - 0.5 * (b.dist - a.dist) / k, 0.0, 1.0);",
    "  let d = mix(b.dist, a.dist, h) + k * h * (1.0 - h);",
    "  return SdfHit(d, prov);",
    "}",
    "",
    "fn eval_sdf(p: vec3<f32>) -> SdfHit {",
  ];

  for (let i = 0; i <= maxNode; i++) {
    const op = wasm.getOpCode(i);
    const a = wasm.getArgA(i) >>> 0;
    const b = wasm.getArgB(i) >>> 0;
    const c = wasm.getArgC(i) >>> 0;
    const prov = wasm.getProvId(i) >>> 0;

    let distExpr = "0.0";
    let provExpr = "0u";
    let handledSmooth = false;

    switch (op) {
      case OP_CONST:
        distExpr = formatF32(wasm.getConstVal(i));
        break;
      case OP_PARAM:
        distExpr = `sdf_params[${a}u]`;
        break;
      case OP_X:
        distExpr = "p.x";
        break;
      case OP_Y:
        distExpr = "p.y";
        break;
      case OP_Z:
        distExpr = "p.z";
        break;
      case OP_NEG:
        distExpr = `-d_${a}`;
        provExpr = `p_${a}`;
        break;
      case OP_ABS:
        distExpr = `abs(d_${a})`;
        provExpr = `p_${a}`;
        break;
      case OP_SQRT:
        distExpr = `sqrt(max(d_${a}, 0.0))`;
        provExpr = `p_${a}`;
        break;
      case OP_SQUARE:
        distExpr = `(d_${a} * d_${a})`;
        provExpr = `p_${a}`;
        break;
      case OP_SIN:
        distExpr = `sin(d_${a})`;
        provExpr = `p_${a}`;
        break;
      case OP_COS:
        distExpr = `cos(d_${a})`;
        provExpr = `p_${a}`;
        break;
      case OP_ADD:
        distExpr = `(d_${a} + d_${b})`;
        provExpr = `select(p_${b}, p_${a}, p_${a} != 0u)`;
        break;
      case OP_SUB:
        distExpr = `(d_${a} - d_${b})`;
        provExpr = `select(p_${b}, p_${a}, p_${a} != 0u)`;
        break;
      case OP_MUL:
        distExpr = `(d_${a} * d_${b})`;
        provExpr = `select(p_${b}, p_${a}, p_${a} != 0u)`;
        break;
      case OP_DIV:
        distExpr = `select(0.0, d_${a} / d_${b}, d_${b} != 0.0)`;
        provExpr = `select(p_${b}, p_${a}, p_${a} != 0u)`;
        break;
      case OP_MIN:
        distExpr = `min(d_${a}, d_${b})`;
        provExpr = `select(select(p_${a}, p_${b}, p_${b} != 0u), select(p_${b}, p_${a}, p_${a} != 0u), d_${a} <= d_${b})`;
        break;
      case OP_MAX:
        distExpr = `max(d_${a}, d_${b})`;
        provExpr = `select(select(p_${a}, p_${b}, p_${b} != 0u), select(p_${b}, p_${a}, p_${a} != 0u), d_${a} >= d_${b})`;
        break;
      case OP_SMIN:
        lines.push(`  let h_${i}: SdfHit = sdf_smin(SdfHit(d_${a}, p_${a}), SdfHit(d_${b}, p_${b}), d_${c});`);
        lines.push(`  let d_${i}: f32 = h_${i}.dist;`);
        lines.push(`  let p_${i}: u32 = ${prov !== 0 ? `${prov}u` : `h_${i}.prov`};`);
        handledSmooth = true;
        break;
      case OP_SMAX:
        lines.push(`  let h_${i}: SdfHit = sdf_smax(SdfHit(d_${a}, p_${a}), SdfHit(d_${b}, p_${b}), d_${c});`);
        lines.push(`  let d_${i}: f32 = h_${i}.dist;`);
        lines.push(`  let p_${i}: u32 = ${prov !== 0 ? `${prov}u` : `h_${i}.prov`};`);
        handledSmooth = true;
        break;
      default:
        break;
    }

    if (!handledSmooth) {
      lines.push(`  let d_${i}: f32 = ${distExpr};`);
      lines.push(`  let p_${i}: u32 = ${prov !== 0 ? `${prov}u` : provExpr};`);
    }
  }

  lines.push(`  return SdfHit(d_${maxNode}, p_${maxNode});`);
  lines.push("}");

  return { code: lines.join("\n"), nodeCount: maxNode + 1 };
}

/**
 * Compiles an AssemblyScript SDF tape subgraph into standalone WebGPU WGSL shaders
 * for sphere-traced rendering (with provenance ID picking) and compute grid evaluation.
 */
export function compileSdfTapeToWgsl(
  builder: SdfTapeBuilder,
  root: SdfNodeId,
  options: WgslCodegenOptions = {},
): WgslShaderBundle {
  const maxSteps = options.maxRaySteps ?? 96;
  const hitEps = formatF32(options.hitEpsilon ?? 1e-4);
  const maxDist = formatF32(options.maxRayDist ?? 200.0);
  const [wx, wy, wz] = options.workgroupSize ?? [4, 4, 4];

  const { code: evalSdfWgsl, nodeCount } = buildEvalSdfModule(builder, root);
  const paramLayout = builder.getParamNames();

  const raymarchFragmentWgsl = [
    evalSdfWgsl,
    "",
    "struct RaymarchCamera {",
    "  inv_view_proj: mat4x4<f32>,",
    "  eye: vec3<f32>,",
    "  _pad: f32,",
    "};",
    "",
    "@group(0) @binding(1) var<uniform> camera: RaymarchCamera;",
    "",
    "struct FragOut {",
    "  @location(0) color: vec4<f32>,",
    "  @location(1) provenance: u32,",
    "};",
    "",
    "fn eval_normal(p: vec3<f32>) -> vec3<f32> {",
    "  let e = vec2<f32>(1e-3, -1e-3);",
    "  let n =",
    "    e.xyy * eval_sdf(p + e.xyy).dist +",
    "    e.yyx * eval_sdf(p + e.yyx).dist +",
    "    e.yxy * eval_sdf(p + e.yxy).dist +",
    "    e.xxx * eval_sdf(p + e.xxx).dist;",
    "  return normalize(n);",
    "}",
    "",
    "@fragment",
    "fn fs_main(@location(0) uv: vec2<f32>) -> FragOut {",
    "  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 1.0, 1.0);",
    "  let world_far = camera.inv_view_proj * ndc;",
    "  let ro = camera.eye;",
    "  let rd = normalize(world_far.xyz / world_far.w - ro);",
    "",
    "  var t: f32 = 0.0;",
    "  var hit: SdfHit = SdfHit(1e9, 0u);",
    `  for (var step: i32 = 0; step < ${maxSteps}; step = step + 1) {`,
    "    let pos = ro + rd * t;",
    "    hit = eval_sdf(pos);",
    `    if (abs(hit.dist) < ${hitEps}) {`,
    "      let n = eval_normal(pos);",
    "      let key_dir = normalize(vec3<f32>(0.55, 0.72, 0.42));",
    "      let fill_dir = normalize(vec3<f32>(-0.6, -0.3, 0.7));",
    "      let diff = max(dot(n, key_dir), 0.0) * 0.85 + max(dot(n, fill_dir), 0.0) * 0.25;",
    "      let half_v = normalize(key_dir - rd);",
    "      let spec = pow(max(dot(n, half_v), 0.0), 48.0) * 0.35;",
    "      let base = vec3<f32>(0.72, 0.76, 0.82);",
    "      let lit = base * (0.14 + diff) + vec3<f32>(spec);",
    "      return FragOut(vec4<f32>(lit, 1.0), hit.prov);",
    "    }",
    "    t = t + max(abs(hit.dist), 1e-4);",
    `    if (t > ${maxDist}) { break; }`,
    "  }",
    "  return FragOut(vec4<f32>(0.08, 0.09, 0.11, 1.0), 0u);",
    "}",
  ].join("\n");

  const computeGridWgsl = [
    evalSdfWgsl,
    "",
    "struct GridSpec {",
    "  origin: vec3<f32>,",
    "  step: f32,",
    "  dims: vec3<u32>,",
    "  _pad: u32,",
    "};",
    "",
    "@group(0) @binding(1) var<uniform> grid: GridSpec;",
    "@group(0) @binding(2) var<storage, read_write> grid_out: array<SdfHit>;",
    "",
    `@compute @workgroup_size(${wx}, ${wy}, ${wz})`,
    "fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  if (gid.x >= grid.dims.x || gid.y >= grid.dims.y || gid.z >= grid.dims.z) {",
    "    return;",
    "  }",
    "  let p = grid.origin + vec3<f32>(gid) * grid.step;",
    "  let idx = gid.x + grid.dims.x * (gid.y + grid.dims.y * gid.z);",
    "  grid_out[idx] = eval_sdf(p);",
    "}",
  ].join("\n");

  return {
    evalSdfWgsl,
    raymarchFragmentWgsl,
    computeGridWgsl,
    paramLayout,
    nodeCount,
  };
}

/**
 * Packs current symbolic parameter values into a `Float32Array` matching
 * `bundle.paramLayout` for zero-recompile WebGPU buffer updates.
 */
export function packSdfParamsBuffer(builder: SdfTapeBuilder, paramLayout: readonly string[]): Float32Array {
  const out = new Float32Array(Math.max(1, paramLayout.length));
  for (let i = 0; i < paramLayout.length; i++) {
    out[i] = builder.getParam(paramLayout[i]!);
  }
  return out;
}
