// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime
 * High-performance WebAssembly data-oriented DAE arena, memoized Salsa queries,
 * structural analysis, numerical integrators, and symbolic solvers.
 */

export * from "./analysis/dae_flowpipe.js";
export * from "./analysis/octagon_dbm.js";
export * from "./analysis/outward_rounding.js";
export * from "./analysis/wasm_blt.js";
export * from "./analysis/wasm_constrained_zonotope.js";
export * from "./analysis/wasm_egraph_simplifier.js";
export * from "./analysis/wasm_interval.js";
export * from "./analysis/wasm_kernels_bridge.js";
export * from "./analysis/wasm_pantelides.js";
export * from "./analysis/wasm_pbox.js";
export * from "./analysis/wasm_sbg.js";
export * from "./analysis/wasm_zonotope.js";
export * from "./analysis/wasm_zonotope_reach.js";
export * from "./autodiff/fused_kernel.js";
export * from "./autodiff/sparse_hessian_coloring.js";
export * from "./autodiff/wasm-adjoint-synthesizer.js";
export * from "./autodiff/wasm-cfg.js";
export * from "./autodiff/wasm_event_relaxer.js";
export * from "./autodiff/wasm_isolation.js";
export * from "./autodiff/wasm_tape.js";
export * from "./config/config_client.js";
export * from "./config/indexeddb_snapshot.js";
export * from "./dae/arena_runtime_state.js";
export * from "./dae/dae_printer.js";
export * from "./dae/facets/index.js";
export * from "./dae/fluent/index.js";
export * from "./dae/polyglot_inliner.js";
export * from "./dae/problem_types.js";
export * from "./dae/wasm_dae.js";
export * from "./dae/wasm_evaluator.js";
export * from "./dae/wasm_fold.js";
export * from "./dae/wasm_init.js";
export * from "./dae/wasm_neural_block.js";
export * from "./dae/wasm_statement_executor.js";
export * from "./dae/wasm_table.js";
export * from "./formal/abstract_interpretation/interval_domain.js";
export * from "./formal/cdcl_sat.js";
export * from "./formal/hc4_contractor.js";
export * from "./formal/ic3_engine.js";
export {
  ExactLraSimplexSolver,
  LraSimplexSolver,
  type ExactLraCheckResult,
  type ExactLraConstraint,
  type LinearOp,
  type LraCheckResult,
  type LraConstraint,
} from "./formal/lra_simplex.js";
export * from "./formal/oracles/index.js";
export * from "./formal/polyglot_drift_checker.js";
export * from "./formal/proof_manifest.js";
export * from "./formal/rational.js";
export * from "./formal/reliability/bdd_fault_tree.js";
export * from "./formal/reliability/ctmc_pmc.js";
export * from "./formal/requirement_binder.js";
export * from "./formal/simplification_waterfall.js";
export * from "./formal/stl_monitor.js";
export * from "./formal/theory_coordinator.js";
export * from "./formal/verdict.js";
export * from "./gpu/wasm_gpu_buffers.js";
export * from "./gpu/wasm_memory_planner.js";
export * from "./gpu/webgpu_reasoner.js";
export * from "./gpu/webgpu_shacl_bridge.js";
export * from "./interop/blast_radius_runner.js";
export * from "./interop/correspondence-coordinator.js";
export * from "./interop/cst-polyglot-adapters.js";
export * from "./interop/gdt_schema.js";
export * from "./interop/polyglot-transformer.js";
export * from "./interop/polyglot_diagnostics.js";
export * from "./interop/provenance.js";
export * from "./interop/reqif.js";
export * from "./interop/semantic_coordinator_pipeline.js";
export * from "./interop/shape_refit.js";
export * from "./interop/simplex_reconciler.js";
export * from "./interop/symbol_interop.js";
export * from "./interop/tgg-correspondence-indexer.js";
export * from "./interop/tgg-pattern-interpreter.js";
export * from "./interop/tgg_pic_dispatch.js";
export * from "./interop/thread_hypergraph.js";
export * from "./interop/thread_lockfile.js";
export * from "./interop/thread_serializer.js";
export * from "./interop/thread_whatif.js";
export * from "./interop/trade_study.js";
export * from "./interop/wasm-polyglot-bridge.js";
export * from "./math/csr_graph.js";
export * from "./math/csr_graph_advanced.js";
export * from "./math/dense_linalg.js";
export * from "./math/domain_wasm.js";
export * from "./passes/index.js";
export * from "./rewriting/index.js";

export * from "./pipeline.js";
export * from "./runtime.js";
export * from "./simulation/fmu_subsystem.js";
export * from "./simulation/wasm_cosim.js";
export {
  computeIntegral,
  computeOvershoot,
  computeSettlingTime,
  computeSteadyState,
  parseComparisonOp,
  VerificationRunner,
  VerifyOp,
  verifyTrajectoryDirect,
  type ComparisonOp,
  type TrajectoryConstraint,
  type VerificationResult,
  type SimulationResult as VerifierSimulationResult,
} from "./simulation/wasm_verifier.js";
export * from "./solvers/solvers_bridge.js";
export * from "./solvers/sparse_lu.js";
export * from "./solvers/wasm_bdf.js";
export * from "./solvers/wasm_cad_diagram.js";
export * from "./solvers/wasm_dopri5.js";
export * from "./solvers/wasm_gaussian.js";
export * from "./solvers/wasm_groebner.js";
export * from "./solvers/wasm_qr.js";
export * from "./solvers/wasm_sdp_solver.js";
export * from "./solvers/wasm_sparse_jacobian.js";
export * from "./util/ctrf_reporter.js";
export * from "./util/diff.js";
export * from "./util/html_reporter.js";
export * from "./util/msl_ffi.js";
export * from "./util/port_signature.js";
export * from "./util/sarif_reporter.js";
export * from "./util/symbol_roles.js";
export * from "./util/type_registry.js";
export * from "./workspace/cache_store.js";
export * from "./workspace/container.js";
export * from "./workspace/library-manifest.js";
export * from "./workspace/polyglot_engine.js";
export * from "./workspace/query_engine.js";
export * from "./workspace/wasm-kernel-host.js";
export * from "./workspace/wasm_string_pool.js";
export * from "./workspace/workspace.js";
export { LanguageWorkspaceIndex } from "./workspace/workspace.js";
export * from "./workspace/workspace_linter.js";
export type { SyntaxNode };
import type { SyntaxNode } from "@modelscript/dsl/utils";
export type CSTNode = SyntaxNode;

export * from "./formal/abstract_interpretation/domain.js";
export {
  IntervalDomain,
  IntervalEnvironment,
  NumericalInterval,
} from "./formal/abstract_interpretation/interval_domain.js";

// Semantic Theory Coordinator & Theory Oracles
export * from "./benchmark.js";
export * from "./formal/oracles/index.js";
export * from "./formal/theory_coordinator.js";
export * from "./humanities/coordinator_bridge.js";
export * from "./humanities/quantitative_models.js";
export * from "./humanities/standoff_graph_arena.js";
export * from "./interop/envelope_compliance.js";
export * from "./lsp_types.js";
export * from "./math/double64.js";
export * from "./ml/schemas.js";
export * from "./simulation/wasm_procedural_vm.js";
export * from "./solvers/distributed-krylov.js";
export * from "./util/snowflake.js";
export * from "./utils/hash.js";
export * from "./utils/math.js";
export * from "./utils/xml.js";
export * from "./utils/zip.js";
export * from "./workspace/manifest-projection.js";
export * from "./workspace/manifest.js";
export * from "./workspace/package_index.js";
