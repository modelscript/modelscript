// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * TypeScript Bridge & Loader for `@modelscript/simulate`'s standalone AssemblyScript WASM kernel (`simulate.wasm`).
 *
 * Provides zero-overhead linear-memory access to:
 *  - Volumetric tetrahedral meshing, ray-cast surface voxelization, and tet4 quality metrics
 *  - One-sided Jacobi SVD, RBF/Kriging Gram matrix assembly, Cholesky solve, and SINDy STLSQ
 *  - Gillespie Direct Method SSA, Poisson Tau-Leaping, and Radau IIA coupled stage LU solver
 *  - Power Grid Y-bus assembly, AC Powerflow Newton-Raphson, and DC PTDF/LODF sensitivity matrices
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SimulateWasmExports {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  free(ptr: number): void;

  // Meshing
  mesh_createBoxCoords(
    nx: number,
    ny: number,
    nz: number,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    outCoordsPtr: number,
  ): void;
  mesh_createBoxTets(nx: number, ny: number, nz: number, outElemsPtr: number): number;
  mesh_voxelizeSurface(
    vertsPtr: number,
    indicesPtr: number,
    numTris: number,
    nx: number,
    ny: number,
    nz: number,
    minX: number,
    minY: number,
    minZ: number,
    dx: number,
    outGridPtr: number,
  ): number;
  mesh_tet4QualityMetrics(
    coordsPtr: number,
    elemsPtr: number,
    numElems: number,
    outVolPtr: number,
    outAspectPtr: number,
  ): number;
  mesh_promoteTet4ToTet10(
    coordsPtr: number,
    numNodes: number,
    elemsPtr: number,
    numElems: number,
    outQuadElemsPtr: number,
    outMidCoordsPtr: number,
    outEdgePairsPtr: number,
  ): number;
  mesh_earClip2D(uvPtr: number, ptIdsPtr: number, nVerts: number, outTrisPtr: number): number;
  opf_evalAcBalanceAndJac(
    nBus: number,
    gPtr: number,
    bPtr: number,
    vmPtr: number,
    vaPtr: number,
    outPPtr: number,
    outQPtr: number,
    outDPdVaPtr: number,
    outDPdVmPtr: number,
    outDQdVaPtr: number,
    outDQdVmPtr: number,
  ): void;

  // ROM / Surrogate / SINDy Linear Algebra
  rom_jacobiSvd(
    aPtr: number,
    m: number,
    n: number,
    uPtr: number,
    sPtr: number,
    vtPtr: number,
    maxSweeps: number,
  ): number;
  rom_rbfGramMatrix(
    xPtr: number,
    nSamples: number,
    dim: number,
    kernelKind: number,
    eps: number,
    nugget: number,
    outKPtr: number,
  ): void;
  rom_choleskySolve(aPtr: number, bPtr: number, n: number, outXPtr: number): number;
  rom_stlsq(
    thetaPtr: number,
    targetPtr: number,
    nSamples: number,
    nFeatures: number,
    threshold: number,
    ridgeAlpha: number,
    maxIter: number,
    outXiPtr: number,
  ): number;

  // Integrators & Stochastic Jump Processes
  ssa_seed(seed: bigint): void;
  ssa_gillespieTrajectory(
    nSpecies: number,
    nReactions: number,
    initStatePtr: number,
    ratesPtr: number,
    reactRowPtr: number,
    reactSpeciesPtr: number,
    reactOrderPtr: number,
    stoichRowPtr: number,
    stoichSpeciesPtr: number,
    stoichDeltaPtr: number,
    t0: number,
    tEnd: number,
    numOutputs: number,
    maxSteps: number,
    seed: bigint,
    outTimesPtr: number,
    outStatesPtr: number,
  ): number;
  ssa_tauLeapTrajectory(
    nSpecies: number,
    nReactions: number,
    initStatePtr: number,
    ratesPtr: number,
    reactRowPtr: number,
    reactSpeciesPtr: number,
    reactOrderPtr: number,
    stoichRowPtr: number,
    stoichSpeciesPtr: number,
    stoichDeltaPtr: number,
    t0: number,
    tEnd: number,
    tau: number,
    numOutputs: number,
    seed: bigint,
    outTimesPtr: number,
    outStatesPtr: number,
  ): number;
  radau_assembleAndSolveStage(
    s: number,
    n: number,
    h: number,
    butcherAPtr: number,
    jacPtr: number,
    massPtr: number,
    rhsPtr: number,
    outDeltaZPtr: number,
  ): number;

  // Power Grid
  grid_assembleYbus(
    nBus: number,
    nBranch: number,
    fromPtr: number,
    toPtr: number,
    rPtr: number,
    xPtr: number,
    bShuntPtr: number,
    tapPtr: number,
    shiftPtr: number,
    busGShuntPtr: number,
    busBShuntPtr: number,
    outGPtr: number,
    outBPtr: number,
  ): void;
  grid_acPowerflowNR(
    nBus: number,
    busTypePtr: number,
    gPtr: number,
    bPtr: number,
    pSpecPtr: number,
    qSpecPtr: number,
    vmPtr: number,
    vaPtr: number,
    tol: number,
    maxIter: number,
  ): number;
  grid_computePtdfLodf(
    nBus: number,
    nBranch: number,
    slackBus: number,
    fromPtr: number,
    toPtr: number,
    xPtr: number,
    outPtdfPtr: number,
    outLodfPtr: number,
  ): number;

  // Control Synthesis & Bifurcation Continuation
  ctrl_lyapunovSolve(aPtr: number, qPtr: number, n: number, outXPtr: number): number;
  ctrl_careNewton(
    aPtr: number,
    bPtr: number,
    qPtr: number,
    rPtr: number,
    n: number,
    m: number,
    maxIter: number,
    tol: number,
    outPPtr: number,
    outKPtr: number,
  ): number;
  palc_borderedSolve(
    jacPtr: number,
    dfdLambdaPtr: number,
    txPtr: number,
    tLambda: number,
    resPtr: number,
    arcRes: number,
    n: number,
    outSolPtr: number,
  ): number;

  // Harmonics, QSS1 & SDE Ensemble
  grid_harmonicsSolveOrder(
    nBus: number,
    gPtr: number,
    bPtr: number,
    iRePtr: number,
    iImPtr: number,
    outVRePtr: number,
    outVImPtr: number,
  ): number;
  qss1_integrateLinear(
    n: number,
    aPtr: number,
    bPtr: number,
    x0Ptr: number,
    dqPtr: number,
    t0: number,
    tEnd: number,
    maxEvents: number,
    outXPtr: number,
  ): number;
  sde_gbmEnsemble(
    nPaths: number,
    nSteps: number,
    dt: number,
    x0: number,
    mu: number,
    sigma: number,
    seed: bigint,
    outMeanPtr: number,
    outVarPtr: number,
  ): void;

  // SCOPF, AC-OPF & Unit Commitment
  scopf_screen_n1_contingencies(
    nBranch: number,
    nCont: number,
    contBranchIdxPtr: number,
    baseFlowsPtr: number,
    lodfPtr: number,
    rateEmergPtr: number,
    islandingMaskPtr: number,
    tolMw: number,
    maxOut: number,
    outContIdxPtr: number,
    outMonIdxPtr: number,
    outPostFlowPtr: number,
    outViolMwPtr: number,
    outSummaryPtr: number,
  ): number;
  scopf_solve_projected_qp(
    nBus: number,
    nBranch: number,
    nGen: number,
    genBusPtr: number,
    pMinPtr: number,
    pMaxPtr: number,
    c2Ptr: number,
    c1Ptr: number,
    c0Ptr: number,
    busLoadPtr: number,
    ptdfPtr: number,
    lodfPtr: number,
    rateAPtr: number,
    rateEmergPtr: number,
    islandingMaskPtr: number,
    nInitCuts: number,
    initCutContPtr: number,
    initCutMonPtr: number,
    tolMw: number,
    maxCuttingIter: number,
    outPgPtr: number,
    outFlowsPtr: number,
    outShadowPtr: number,
    outSummaryPtr: number,
  ): number;
  ac_opf_newton_step(
    nBus: number,
    nGen: number,
    nRated: number,
    sbase: number,
    gBusPtr: number,
    bBusPtr: number,
    pLoadPuPtr: number,
    qLoadPuPtr: number,
    genBusPtr: number,
    c2Ptr: number,
    c1Ptr: number,
    brFromPtr: number,
    brToPtr: number,
    brRPtr: number,
    brXPtr: number,
    brBChgPtr: number,
    brRatePuPtr: number,
    xLBPtr: number,
    xUBPtr: number,
    xPtr: number,
    sPtr: number,
    lamPtr: number,
    nuPtr: number,
    zLPtr: number,
    zUPtr: number,
    mu: number,
    tau: number,
    reg: number,
    outDiagPtr: number,
  ): number;
  uc_dp_dispatch(
    nGen: number,
    nPeriods: number,
    dtHours: number,
    demandPtr: number,
    reserveRatio: number,
    pMinPtr: number,
    pMaxPtr: number,
    c1Ptr: number,
    c0Ptr: number,
    startupCostPtr: number,
    shutdownCostPtr: number,
    minUpPtr: number,
    minDownPtr: number,
    rampUpPtr: number,
    rampDownPtr: number,
    initStatePtr: number,
    initPgPtr: number,
    outCommitPtr: number,
    outPgPtr: number,
    outSummaryPtr: number,
  ): number;
  rlvr_eval_powergrid_batch(
    nBus: number,
    nBranch: number,
    nGen: number,
    slackBus: number,
    fromPtr: number,
    toPtr: number,
    xPtr: number,
    rateAPtr: number,
    rateEmergPtr: number,
    busLoadPtr: number,
    busVmPtr: number,
    busVMinPtr: number,
    busVMaxPtr: number,
    genBusPtr: number,
    pMinPtr: number,
    pMaxPtr: number,
    c2Ptr: number,
    c1Ptr: number,
    c0Ptr: number,
    pgBatchPtr: number,
    numCandidates: number,
    tolMw: number,
    refCost: number,
    ptdfPtr: number,
    lodfPtr: number,
    outVerdictsPtr: number,
  ): number;

  // Continuous & Hybrid Adjoint Kernels
  adjoint_hermite_interp(
    tapePtr: number,
    nSegs: number,
    nStates: number,
    nAlg: number,
    t: number,
    hintSegIdx: number,
    outXPtr: number,
    outDxPtr: number,
    outYPtr: number,
  ): number;
  adjoint_rk4_backward_step(
    nStates: number,
    nParams: number,
    dt: number,
    lambdaNextPtr: number,
    jyNextPtr: number,
    jyMidPtr: number,
    jyCurrPtr: number,
    gyNextPtr: number,
    gyMidPtr: number,
    gyCurrPtr: number,
    jpQ1Ptr: number,
    jpQ2Ptr: number,
    outLambdaCurrPtr: number,
    accumGradPPtr: number,
  ): number;
  adjoint_saltation_apply(
    nStates: number,
    lambdaPlusPtr: number,
    fMinusPtr: number,
    fPlusPtr: number,
    normalPtr: number,
    jacResetPtr: number,
    denomTol: number,
    outLambdaMinusPtr: number,
  ): number;
  adjoint_batch_quadrature(
    nSteps: number,
    nStates: number,
    nParams: number,
    timesPtr: number,
    lambdasPtr: number,
    jpsPtr: number,
    dgDpPtr: number,
    rule: number,
    outGradPPtr: number,
  ): number;

  // Control Synthesis, Box QP & UQ Kernels
  ctrl_solve_care(
    aPtr: number,
    sPtr: number,
    qPtr: number,
    n: number,
    maxIter: number,
    tol: number,
    resTol: number,
    outXPtr: number,
  ): number;
  ctrl_solve_box_qp(
    hPtr: number,
    gPtr: number,
    lbPtr: number,
    ubPtr: number,
    x0Ptr: number,
    n: number,
    maxIter: number,
    tol: number,
    outXPtr: number,
  ): number;
  uq_pce_eval_basis(
    xiPtr: number,
    nSamples: number,
    dim: number,
    familiesPtr: number,
    alphaBetaPtr: number,
    maxDegree: number,
    multiIndicesPtr: number,
    numBasis: number,
    outPsiPtr: number,
  ): number;
  uq_pce_fit_ols(
    psiPtr: number,
    yPtr: number,
    nSamples: number,
    numBasis: number,
    ridgeLambda: number,
    outCoeffsPtr: number,
    outQ2LooPtr: number,
  ): number;
  uq_form_hlrf_step(
    uPtr: number,
    gradPtr: number,
    gVal: number,
    n: number,
    stepSize: number,
    outUNextPtr: number,
    outDirPtr: number,
    outAlphaPtr: number,
    outStatsPtr: number,
  ): number;
  uq_fosm_moments(
    y0Ptr: number,
    jacPtr: number,
    covXPtr: number,
    m: number,
    n: number,
    outMeanYPtr: number,
    outCovYPtr: number,
    outStdYPtr: number,
    outVarContribPtr: number,
  ): number;
  uq_sobol_halton_samples(
    sequenceKind: number,
    nSamples: number,
    dim: number,
    skip: number,
    outPtr: number,
  ): number;

  // Optimizer Kernels (L-BFGS, Levenberg-Marquardt, Adam/AdamW, Dense SQP)
  opt_lbfgs_two_loop(
    n: number,
    m: number,
    sPtr: number,
    yPtr: number,
    rhoPtr: number,
    gPtr: number,
    hasBounds: number,
    lbPtr: number,
    ubPtr: number,
    xPtr: number,
    outDirPtr: number,
  ): number;
  opt_lm_step(
    m: number,
    n: number,
    jacPtr: number,
    resPtr: number,
    lambda: number,
    diagScaleMode: number,
    outDxPtr: number,
  ): number;
  opt_adam_step(
    n: number,
    stepIdx: number,
    lr: number,
    beta1: number,
    beta2: number,
    eps: number,
    weightDecay: number,
    isAdamW: number,
    paramsPtr: number,
    gradsPtr: number,
    mPtr: number,
    vPtr: number,
    hasBounds: number,
    lbPtr: number,
    ubPtr: number,
  ): number;
  opt_sqp_kkt_step(
    n: number,
    nEq: number,
    hPtr: number,
    jPtr: number,
    gradPtr: number,
    cPtr: number,
    zPtr: number,
    lbPtr: number,
    ubPtr: number,
    outDPtr: number,
    outLambdaPtr: number,
  ): number;
  opt_sqp_bfgs_update(n: number, hPtr: number, sPtr: number, yPtr: number): number;

  // DSP & Water Hydraulic Sensitivity Kernels
  dsp_welch_psd(
    signalPtr: number,
    n: number,
    sampleRate: number,
    segLen: number,
    overlap: number,
    windowKind: number,
    detrendMean: number,
    outFreqPtr: number,
    outPsdPtr: number,
  ): number;
  dsp_dwt_db4_forward(
    signalPtr: number,
    n: number,
    levels: number,
    outCoeffsPtr: number,
    outLengthsPtr: number,
  ): number;
  dsp_dwt_db4_inverse(
    coeffsPtr: number,
    lengthsPtr: number,
    levels: number,
    outSignalPtr: number,
  ): number;
  dsp_biquad_sos_filter(
    signalPtr: number,
    n: number,
    sosPtr: number,
    numSections: number,
    zeroPhase: number,
    outPtr: number,
  ): number;
  dsp_savgol_filter(
    signalPtr: number,
    n: number,
    coeffsPtr: number,
    windowSize: number,
    outPtr: number,
  ): number;
  water_gga_sensitivity_solve(
    nJunc: number,
    nPipes: number,
    jacPtr: number,
    pipeFromPtr: number,
    pipeToPtr: number,
    pipeCondPtr: number,
    outDhDqPtr: number,
    outDqPipeDqPtr: number,
  ): number;

  // WAM Residual MLP Trainer Kernels
  wam_mlp_forward(
    xPtr: number,
    nSamples: number,
    layerDimsPtr: number,
    numLayers: number,
    weightsPtr: number,
    biasesPtr: number,
    actKind: number,
    outYPtr: number,
  ): void;
  wam_mlp_train_epoch(
    xPtr: number,
    yPtr: number,
    nSamples: number,
    batchSize: number,
    layerDimsPtr: number,
    numLayers: number,
    weightsPtr: number,
    biasesPtr: number,
    mWeightsPtr: number,
    vWeightsPtr: number,
    mBiasesPtr: number,
    vBiasesPtr: number,
    epochStepBase: number,
    lr: number,
    l2Reg: number,
    actKind: number,
    shuffleOrderPtr: number,
  ): number;

  // FEA Sparse CSR & SA-AMG Kernels
  amg_spmvCsrF64(n: number, rowPtr: number, colPtr: number, valPtr: number, xPtr: number, yPtr: number): void;
  amg_spmvCsrF32(n: number, rowPtr: number, colPtr: number, valPtr: number, xPtr: number, yPtr: number): void;
  amg_jacobiSmoothF64(
    n: number,
    rowPtr: number,
    colPtr: number,
    valPtr: number,
    diagInvPtr: number,
    bPtr: number,
    xPtr: number,
    resPtr: number,
    omega: number,
    sweeps: number,
  ): void;
  amg_jacobiSmoothF32(
    n: number,
    rowPtr: number,
    colPtr: number,
    valPtr: number,
    diagInvPtr: number,
    bPtr: number,
    xPtr: number,
    resPtr: number,
    omega: number,
    sweeps: number,
  ): void;
  amg_pcgJacobiSolve(
    n: number,
    rowPtr: number,
    colPtr: number,
    valPtr: number,
    diagInvPtr: number,
    bPtr: number,
    xPtr: number,
    tol: number,
    maxIter: number,
    outMetaPtr: number,
  ): number;

  // CFD Compressible FVM Kernels
  cfd_computeMaxWaveSpeed(
    totalCells: number,
    invDx: number,
    invDy: number,
    invDz: number,
    statePtr: number,
    gamma: number,
    minRho: number,
    minP: number,
    viscous: number,
    gasConstantR: number,
    muRef: number,
    tRef: number,
    suthS: number,
    prandtl: number,
    invD2Sum: number,
  ): number;
  cfd_enforcePositivity(
    totalCells: number,
    nVars: number,
    gamma: number,
    minRho: number,
    minP: number,
    statePtr: number,
  ): void;
  cfd_sspRk3Update(
    totalLen: number,
    stage: number,
    dt: number,
    u0Ptr: number,
    u1Ptr: number,
    statePtr: number,
    rhsPtr: number,
  ): void;
  cfd_hllcFluxSweep1D(
    nFaces: number,
    uLPtr: number,
    uRPtr: number,
    stride: number,
    nx: number,
    ny: number,
    nz: number,
    gamma: number,
    minRho: number,
    minP: number,
    hasSa: number,
    outFluxPtr: number,
  ): void;
  cfd_unstructuredFaceFluxSweep(
    numCells: number,
    numFaces: number,
    fluxKind: number,
    gamma: number,
    minRho: number,
    minP: number,
    entropyFixDelta: number,
    statePtr: number,
    uLPtr: number,
    uRPtr: number,
    ownerPtr: number,
    neighborPtr: number,
    nxPtr: number,
    nyPtr: number,
    nzPtr: number,
    areaPtr: number,
    volumesPtr: number,
    rhsPtr: number,
  ): void;
  cfd_unstructuredBoundaryFluxSweep(
    numCells: number,
    numFaces: number,
    fluxKind: number,
    gamma: number,
    minRho: number,
    minP: number,
    entropyFixDelta: number,
    statePtr: number,
    cellPtr: number,
    nxPtr: number,
    nyPtr: number,
    nzPtr: number,
    areaPtr: number,
    bcTypePtr: number,
    hasFarfield: number,
    farfieldPtr: number,
    hasInlet: number,
    inletPtr: number,
    hasOutletP: number,
    outletPressure: number,
    volumesPtr: number,
    rhsPtr: number,
  ): void;
  cfd_dgRusanovFluxBatch(
    nFaces: number,
    uLPtr: number,
    uRPtr: number,
    stride: number,
    nx: number,
    ny: number,
    nz: number,
    gamma: number,
    minRho: number,
    minP: number,
    outFluxPtr: number,
  ): void;
  cfd_dgLagrangeDerivContract(
    nLines: number,
    n1: number,
    nVars: number,
    dPtr: number,
    lineFluxPtr: number,
    numFluxLPtr: number,
    numFluxRPtr: number,
    invW0: number,
    invWn: number,
    scale: number,
    outRhsPtr: number,
  ): void;
  cfd_dgVolumeFluxDeriv3D(
    nx: number,
    ny: number,
    nz: number,
    dx: number,
    dy: number,
    dz: number,
    n1: number,
    is3D: number,
    fluxKind: number,
    bcX: number,
    bcY: number,
    bcZ: number,
    gamma: number,
    minRho: number,
    minP: number,
    dPtr: number,
    weightsPtr: number,
    statePtr: number,
    rhsPtr: number,
  ): void;

  // NILSS Chaotic Adjoint Kernels
  nilss_modifiedGramSchmidtQR(qPtr: number, rPtr: number, n: number, m: number): number;
  nilss_solveBlockTridiagonal(
    aPtr: number,
    bPtr: number,
    cPtr: number,
    dPtr: number,
    xPtr: number,
    numBlocks: number,
    m: number,
  ): number;
}

let _cachedExports: SimulateWasmExports | null = null;
let _loadAttempted = false;

function resolveSimulateWasmPath(): string | null {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(dir, "../../../dsl/dist/modelscript-core.wasm"),
      path.resolve(dir, "../../dsl/dist/modelscript-core.wasm"),
      path.resolve(process.cwd(), "packages/dsl/dist/modelscript-core.wasm"),
      path.resolve(dir, "simulate.wasm"),
      path.resolve(dir, "../../build/simulate.wasm"),
      path.resolve(dir, "../../dist/wasm/simulate.wasm"),
      path.resolve(dir, "../wasm/simulate.wasm"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } catch {
    // Browser environment
  }
  return null;
}

/**
 * Registers pre-loaded simulate kernel exports (e.g. from `@modelscript/native` wasm2c addon).
 */
export function setSimulateWasmExports(exports: SimulateWasmExports | null): void {
  _cachedExports = exports;
  _loadAttempted = exports !== null;
}

/**
 * Synchronously loads and caches `simulate.wasm` (or native `wasm2c` kernel if registered) in Node environments.
 * Returns `null` if unavailable (e.g., browser before async init).
 */
export function getSimulateWasmSync(): SimulateWasmExports | null {
  if (_cachedExports) return _cachedExports;
  if (_loadAttempted) return null;
  _loadAttempted = true;

  if (typeof process !== "undefined" && process.env?.["MODELSCRIPT_BACKEND"] !== "wasm") {
    const nativeAddon = (globalThis as { __modelscript_native_addon__?: { simulate?: SimulateWasmExports } })
      .__modelscript_native_addon__;
    if (nativeAddon?.simulate) {
      _cachedExports = nativeAddon.simulate;
      return _cachedExports;
    }
  }

  const wasmPath = resolveSimulateWasmPath();
  if (!wasmPath) return null;

  try {
    const bytes = fs.readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {
      env: {
        abort: () => {
          throw new Error("[simulate.wasm] AssemblyScript abort");
        },
      },
      parser: { logInt: () => {} },
      engine: { debugLog: () => {} },
      host: { runHostQuery: () => 0 },
    });
    _cachedExports = inst.exports as unknown as SimulateWasmExports;
    return _cachedExports;
  } catch {
    return null;
  }
}

/**
 * Asynchronously loads and caches `modelscript-core.wasm` / `simulate.wasm` (works in both Node and browser).
 */
export async function initSimulateWasm(wasmBytes?: ArrayBuffer | Uint8Array): Promise<SimulateWasmExports | null> {
  if (_cachedExports) return _cachedExports;
  if (wasmBytes) {
    const res = await WebAssembly.instantiate(wasmBytes as BufferSource, {
      env: {
        abort: () => {
          throw new Error("[simulate.wasm] AssemblyScript abort");
        },
      },
      parser: { logInt: () => {} },
      engine: { debugLog: () => {} },
      host: { runHostQuery: () => 0 },
    });
    const inst = "instance" in res ? res.instance : res;
    _cachedExports = inst.exports as unknown as SimulateWasmExports;
    _loadAttempted = true;
    return _cachedExports;
  }
  return getSimulateWasmSync();
}

// ─────────────────────────────────────────────────────────────────────────────
// High-Level Typed Wrappers
// ─────────────────────────────────────────────────────────────────────────────

export function wasmVoxelizeSurface(
  vertices: Float32Array,
  indices: Uint32Array,
  nx: number,
  ny: number,
  nz: number,
  minX: number,
  minY: number,
  minZ: number,
  dx: number,
): { grid: Uint8Array; solidCount: number } | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const numTris = Math.floor(indices.length / 3);
  const totalVoxels = nx * ny * nz;
  const vPtr = w.alloc(vertices.byteLength);
  const iPtr = w.alloc(indices.byteLength);
  const gPtr = w.alloc(totalVoxels);

  try {
    new Float32Array(w.memory.buffer, vPtr, vertices.length).set(vertices);
    new Uint32Array(w.memory.buffer, iPtr, indices.length).set(indices);
    const solidCount = w.mesh_voxelizeSurface(vPtr, iPtr, numTris, nx, ny, nz, minX, minY, minZ, dx, gPtr);
    const grid = new Uint8Array(totalVoxels);
    grid.set(new Uint8Array(w.memory.buffer, gPtr, totalVoxels));
    return { grid, solidCount };
  } finally {
    w.free(vPtr);
    w.free(iPtr);
    w.free(gPtr);
  }
}

export function wasmTet4QualityMetrics(
  coords: Float32Array,
  elements: Uint32Array,
): { volumes: Float64Array; aspectRatios: Float64Array; invertedCount: number } | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const numElems = Math.floor(elements.length / 4);
  const cPtr = w.alloc(coords.byteLength);
  const ePtr = w.alloc(elements.byteLength);
  const vPtr = w.alloc(numElems * 8);
  const aPtr = w.alloc(numElems * 8);

  try {
    new Float32Array(w.memory.buffer, cPtr, coords.length).set(coords);
    new Uint32Array(w.memory.buffer, ePtr, elements.length).set(elements);
    const invertedCount = w.mesh_tet4QualityMetrics(cPtr, ePtr, numElems, vPtr, aPtr);
    const volumes = new Float64Array(numElems);
    const aspectRatios = new Float64Array(numElems);
    volumes.set(new Float64Array(w.memory.buffer, vPtr, numElems));
    aspectRatios.set(new Float64Array(w.memory.buffer, aPtr, numElems));
    return { volumes, aspectRatios, invertedCount };
  } finally {
    w.free(cPtr);
    w.free(ePtr);
    w.free(vPtr);
    w.free(aPtr);
  }
}

export function wasmJacobiSvd(
  a: Float64Array,
  m: number,
  n: number,
  maxSweeps = 40,
): { U: Float64Array; S: Float64Array; Vt: Float64Array; sweeps: number } | null {
  const w = getSimulateWasmSync();
  if (!w || m < n || m <= 0 || n <= 0) return null;

  const aPtr = w.alloc(m * n * 8);
  const uPtr = w.alloc(m * n * 8);
  const sPtr = w.alloc(n * 8);
  const vtPtr = w.alloc(n * n * 8);

  try {
    new Float64Array(w.memory.buffer, aPtr, m * n).set(a);
    const sweeps = w.rom_jacobiSvd(aPtr, m, n, uPtr, sPtr, vtPtr, maxSweeps);
    const U = new Float64Array(m * n);
    const S = new Float64Array(n);
    const Vt = new Float64Array(n * n);
    U.set(new Float64Array(w.memory.buffer, uPtr, m * n));
    S.set(new Float64Array(w.memory.buffer, sPtr, n));
    Vt.set(new Float64Array(w.memory.buffer, vtPtr, n * n));
    return { U, S, Vt, sweeps };
  } finally {
    w.free(aPtr);
    w.free(uPtr);
    w.free(sPtr);
    w.free(vtPtr);
  }
}

export function wasmStlsq(
  theta: Float64Array,
  target: Float64Array,
  nSamples: number,
  nFeatures: number,
  threshold: number,
  ridgeAlpha = 1e-6,
  maxIter = 20,
): Float64Array | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const tPtr = w.alloc(nSamples * nFeatures * 8);
  const yPtr = w.alloc(nSamples * 8);
  const xiPtr = w.alloc(nFeatures * 8);

  try {
    new Float64Array(w.memory.buffer, tPtr, nSamples * nFeatures).set(theta);
    new Float64Array(w.memory.buffer, yPtr, nSamples).set(target);
    w.rom_stlsq(tPtr, yPtr, nSamples, nFeatures, threshold, ridgeAlpha, maxIter, xiPtr);
    const xi = new Float64Array(nFeatures);
    xi.set(new Float64Array(w.memory.buffer, xiPtr, nFeatures));
    return xi;
  } finally {
    w.free(tPtr);
    w.free(yPtr);
    w.free(xiPtr);
  }
}

export function wasmRadauStageSolve(
  s: number,
  n: number,
  h: number,
  butcherA: Float64Array,
  jac: Float64Array,
  rhs: Float64Array,
  mass?: Float64Array | null,
): Float64Array | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const sn = s * n;
  const aPtr = w.alloc(s * s * 8);
  const jPtr = w.alloc(n * n * 8);
  const mPtr = mass ? w.alloc(n * n * 8) : 0;
  const rPtr = w.alloc(sn * 8);
  const outPtr = w.alloc(sn * 8);

  try {
    new Float64Array(w.memory.buffer, aPtr, s * s).set(butcherA);
    new Float64Array(w.memory.buffer, jPtr, n * n).set(jac);
    if (mass && mPtr) new Float64Array(w.memory.buffer, mPtr, n * n).set(mass);
    new Float64Array(w.memory.buffer, rPtr, sn).set(rhs);
    const ok = w.radau_assembleAndSolveStage(s, n, h, aPtr, jPtr, mPtr, rPtr, outPtr);
    if (!ok) return null;
    const out = new Float64Array(sn);
    out.set(new Float64Array(w.memory.buffer, outPtr, sn));
    return out;
  } finally {
    w.free(aPtr);
    w.free(jPtr);
    if (mPtr) w.free(mPtr);
    w.free(rPtr);
    w.free(outPtr);
  }
}

export function wasmAcPowerflowNR(
  nBus: number,
  busTypes: Uint8Array,
  G: Float64Array,
  B: Float64Array,
  pSpec: Float64Array,
  qSpec: Float64Array,
  vmInit: Float64Array,
  vaInit: Float64Array,
  tol = 1e-8,
  maxIter = 30,
): { converged: boolean; iterations: number; vm: Float64Array; va: Float64Array } | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const nn = nBus * nBus;
  const btPtr = w.alloc(nBus);
  const gPtr = w.alloc(nn * 8);
  const bPtr = w.alloc(nn * 8);
  const pPtr = w.alloc(nBus * 8);
  const qPtr = w.alloc(nBus * 8);
  const vmPtr = w.alloc(nBus * 8);
  const vaPtr = w.alloc(nBus * 8);

  try {
    new Uint8Array(w.memory.buffer, btPtr, nBus).set(busTypes);
    new Float64Array(w.memory.buffer, gPtr, nn).set(G);
    new Float64Array(w.memory.buffer, bPtr, nn).set(B);
    new Float64Array(w.memory.buffer, pPtr, nBus).set(pSpec);
    new Float64Array(w.memory.buffer, qPtr, nBus).set(qSpec);
    new Float64Array(w.memory.buffer, vmPtr, nBus).set(vmInit);
    new Float64Array(w.memory.buffer, vaPtr, nBus).set(vaInit);

    const iters = w.grid_acPowerflowNR(nBus, btPtr, gPtr, bPtr, pPtr, qPtr, vmPtr, vaPtr, tol, maxIter);
    const vm = new Float64Array(nBus);
    const va = new Float64Array(nBus);
    vm.set(new Float64Array(w.memory.buffer, vmPtr, nBus));
    va.set(new Float64Array(w.memory.buffer, vaPtr, nBus));
    return { converged: iters > 0, iterations: iters > 0 ? iters : maxIter, vm, va };
  } finally {
    w.free(btPtr);
    w.free(gPtr);
    w.free(bPtr);
    w.free(pPtr);
    w.free(qPtr);
    w.free(vmPtr);
    w.free(vaPtr);
  }
}

export function wasmComputePtdfLodf(
  nBus: number,
  slackBus: number,
  fromBus: Int32Array,
  toBus: Int32Array,
  xBranch: Float64Array,
): { ptdf: Float64Array; lodf: Float64Array } | null {
  const w = getSimulateWasmSync();
  if (!w) return null;

  const nBranch = fromBus.length;
  const fPtr = w.alloc(nBranch * 4);
  const tPtr = w.alloc(nBranch * 4);
  const xPtr = w.alloc(nBranch * 8);
  const ptdfPtr = w.alloc(nBranch * nBus * 8);
  const lodfPtr = w.alloc(nBranch * nBranch * 8);

  try {
    new Int32Array(w.memory.buffer, fPtr, nBranch).set(fromBus);
    new Int32Array(w.memory.buffer, tPtr, nBranch).set(toBus);
    new Float64Array(w.memory.buffer, xPtr, nBranch).set(xBranch);
    const ok = w.grid_computePtdfLodf(nBus, nBranch, slackBus, fPtr, tPtr, xPtr, ptdfPtr, lodfPtr);
    if (!ok) return null;
    const ptdf = new Float64Array(nBranch * nBus);
    const lodf = new Float64Array(nBranch * nBranch);
    ptdf.set(new Float64Array(w.memory.buffer, ptdfPtr, nBranch * nBus));
    lodf.set(new Float64Array(w.memory.buffer, lodfPtr, nBranch * nBranch));
    return { ptdf, lodf };
  } finally {
    w.free(fPtr);
    w.free(tPtr);
    w.free(xPtr);
    w.free(ptdfPtr);
    w.free(lodfPtr);
  }
}

export function wasmRbfGramMatrix(
  X: Float64Array,
  nSamples: number,
  dim: number,
  kernelKind: number,
  eps: number,
  nugget = 1e-8,
): Float64Array | null {
  const w = getSimulateWasmSync();
  if (!w || nSamples <= 0 || dim <= 0) return null;

  const xPtr = w.alloc(nSamples * dim * 8);
  const kPtr = w.alloc(nSamples * nSamples * 8);
  try {
    new Float64Array(w.memory.buffer, xPtr, nSamples * dim).set(X);
    w.rom_rbfGramMatrix(xPtr, nSamples, dim, kernelKind, eps, nugget, kPtr);
    const K = new Float64Array(nSamples * nSamples);
    K.set(new Float64Array(w.memory.buffer, kPtr, nSamples * nSamples));
    return K;
  } finally {
    w.free(xPtr);
    w.free(kPtr);
  }
}

export function wasmCholeskySolve(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const w = getSimulateWasmSync();
  if (!w || n <= 0) return null;

  const aPtr = w.alloc(n * n * 8);
  const bPtr = w.alloc(n * 8);
  const xPtr = w.alloc(n * 8);
  try {
    new Float64Array(w.memory.buffer, aPtr, n * n).set(A);
    new Float64Array(w.memory.buffer, bPtr, n).set(b);
    const ok = w.rom_choleskySolve(aPtr, bPtr, n, xPtr);
    if (!ok) return null;
    const x = new Float64Array(n);
    x.set(new Float64Array(w.memory.buffer, xPtr, n));
    return x;
  } finally {
    w.free(aPtr);
    w.free(bPtr);
    w.free(xPtr);
  }
}

export function wasmCareNewton(
  A: Float64Array,
  B: Float64Array,
  Q: Float64Array,
  R: Float64Array,
  n: number,
  m: number,
  K0: Float64Array,
  maxIter = 30,
  tol = 1e-9,
): { P: Float64Array; K: Float64Array; iterations: number } | null {
  const w = getSimulateWasmSync();
  if (!w || n <= 0 || m <= 0) return null;

  const aPtr = w.alloc(n * n * 8);
  const bPtr = w.alloc(n * m * 8);
  const qPtr = w.alloc(n * n * 8);
  const rPtr = w.alloc(m * m * 8);
  const pPtr = w.alloc(n * n * 8);
  const kPtr = w.alloc(m * n * 8);
  try {
    new Float64Array(w.memory.buffer, aPtr, n * n).set(A);
    new Float64Array(w.memory.buffer, bPtr, n * m).set(B);
    new Float64Array(w.memory.buffer, qPtr, n * n).set(Q);
    new Float64Array(w.memory.buffer, rPtr, m * m).set(R);
    new Float64Array(w.memory.buffer, kPtr, m * n).set(K0);
    const iters = w.ctrl_careNewton(aPtr, bPtr, qPtr, rPtr, n, m, maxIter, tol, pPtr, kPtr);
    if (iters <= 0) return null;
    const P = new Float64Array(n * n);
    const K = new Float64Array(m * n);
    P.set(new Float64Array(w.memory.buffer, pPtr, n * n));
    K.set(new Float64Array(w.memory.buffer, kPtr, m * n));
    return { P, K, iterations: iters };
  } finally {
    w.free(aPtr);
    w.free(bPtr);
    w.free(qPtr);
    w.free(rPtr);
    w.free(pPtr);
    w.free(kPtr);
  }
}

export function wasmPalcBorderedSolve(
  jac: Float64Array,
  dfdLambda: Float64Array,
  tx: Float64Array,
  tLambda: number,
  res: Float64Array,
  arcRes: number,
  n: number,
): Float64Array | null {
  const w = getSimulateWasmSync();
  if (!w || n <= 0) return null;

  const jPtr = w.alloc(n * n * 8);
  const dlPtr = w.alloc(n * 8);
  const txPtr = w.alloc(n * 8);
  const rPtr = w.alloc(n * 8);
  const outPtr = w.alloc((n + 1) * 8);
  try {
    new Float64Array(w.memory.buffer, jPtr, n * n).set(jac);
    new Float64Array(w.memory.buffer, dlPtr, n).set(dfdLambda);
    new Float64Array(w.memory.buffer, txPtr, n).set(tx);
    new Float64Array(w.memory.buffer, rPtr, n).set(res);
    const ok = w.palc_borderedSolve(jPtr, dlPtr, txPtr, tLambda, rPtr, arcRes, n, outPtr);
    if (!ok) return null;
    const sol = new Float64Array(n + 1);
    sol.set(new Float64Array(w.memory.buffer, outPtr, n + 1));
    return sol;
  } finally {
    w.free(jPtr);
    w.free(dlPtr);
    w.free(txPtr);
    w.free(rPtr);
    w.free(outPtr);
  }
}

export function wasmHarmonicsSolveOrder(
  nBus: number,
  G: Float64Array,
  B: Float64Array,
  iRe: Float64Array,
  iIm: Float64Array,
): { vRe: Float64Array; vIm: Float64Array } | null {
  const w = getSimulateWasmSync();
  if (!w || nBus <= 0) return null;

  const nn = nBus * nBus;
  const gPtr = w.alloc(nn * 8);
  const bPtr = w.alloc(nn * 8);
  const irPtr = w.alloc(nBus * 8);
  const iiPtr = w.alloc(nBus * 8);
  const vrPtr = w.alloc(nBus * 8);
  const viPtr = w.alloc(nBus * 8);
  try {
    new Float64Array(w.memory.buffer, gPtr, nn).set(G);
    new Float64Array(w.memory.buffer, bPtr, nn).set(B);
    new Float64Array(w.memory.buffer, irPtr, nBus).set(iRe);
    new Float64Array(w.memory.buffer, iiPtr, nBus).set(iIm);
    const ok = w.grid_harmonicsSolveOrder(nBus, gPtr, bPtr, irPtr, iiPtr, vrPtr, viPtr);
    if (!ok) return null;
    const vRe = new Float64Array(nBus);
    const vIm = new Float64Array(nBus);
    vRe.set(new Float64Array(w.memory.buffer, vrPtr, nBus));
    vIm.set(new Float64Array(w.memory.buffer, viPtr, nBus));
    return { vRe, vIm };
  } finally {
    w.free(gPtr);
    w.free(bPtr);
    w.free(irPtr);
    w.free(iiPtr);
    w.free(vrPtr);
    w.free(viPtr);
  }
}

export function wasmPromoteTet4ToTet10(
  nodeCoords: Float32Array,
  numNodes: number,
  elements: Uint32Array,
  numElements: number,
): { quadCoords: Float32Array; quadElements: Uint32Array; edgePairs: Uint32Array; midCount: number } | null {
  const w = getSimulateWasmSync();
  if (!w || numElements <= 0) return null;

  const maxEdges = numElements * 6;
  const cPtr = w.alloc(nodeCoords.byteLength);
  const ePtr = w.alloc(elements.byteLength);
  const qPtr = w.alloc(numElements * 10 * 4);
  const mPtr = w.alloc(maxEdges * 3 * 4);
  const pPtr = w.alloc(maxEdges * 2 * 4);

  try {
    new Float32Array(w.memory.buffer, cPtr, nodeCoords.length).set(nodeCoords);
    new Uint32Array(w.memory.buffer, ePtr, elements.length).set(elements);
    const midCount = w.mesh_promoteTet4ToTet10(cPtr, numNodes, ePtr, numElements, qPtr, mPtr, pPtr);

    const totalNodes = numNodes + midCount;
    const quadCoords = new Float32Array(totalNodes * 3);
    quadCoords.set(nodeCoords, 0);
    quadCoords.set(new Float32Array(w.memory.buffer, mPtr, midCount * 3), numNodes * 3);

    const quadElements = new Uint32Array(numElements * 10);
    quadElements.set(new Uint32Array(w.memory.buffer, qPtr, numElements * 10));

    const edgePairs = new Uint32Array(midCount * 2);
    edgePairs.set(new Uint32Array(w.memory.buffer, pPtr, midCount * 2));

    return { quadCoords, quadElements, edgePairs, midCount };
  } finally {
    w.free(cPtr);
    w.free(ePtr);
    w.free(qPtr);
    w.free(mPtr);
    w.free(pPtr);
  }
}

export function wasmEarClip2D(uv: Float64Array, ptIds: Int32Array): Int32Array | null {
  const w = getSimulateWasmSync();
  const nVerts = ptIds.length;
  if (!w || nVerts < 3) return null;

  const uvPtr = w.alloc(nVerts * 2 * 8);
  const idPtr = w.alloc(nVerts * 4);
  const outPtr = w.alloc((nVerts - 2) * 3 * 4);
  try {
    new Float64Array(w.memory.buffer, uvPtr, nVerts * 2).set(uv);
    new Int32Array(w.memory.buffer, idPtr, nVerts).set(ptIds);
    const triCount = w.mesh_earClip2D(uvPtr, idPtr, nVerts, outPtr);
    const tris = new Int32Array(triCount * 3);
    if (triCount > 0) {
      tris.set(new Int32Array(w.memory.buffer, outPtr, triCount * 3));
    }
    return tris;
  } finally {
    w.free(uvPtr);
    w.free(idPtr);
    w.free(outPtr);
  }
}

export function wasmOpfEvalAcBalanceAndJac(
  nBus: number,
  G: Float64Array,
  B: Float64Array,
  vm: Float64Array,
  va: Float64Array,
): {
  P: Float64Array;
  Q: Float64Array;
  dPdVa: Float64Array;
  dPdVm: Float64Array;
  dQdVa: Float64Array;
  dQdVm: Float64Array;
} | null {
  const w = getSimulateWasmSync();
  if (!w || nBus <= 0) return null;

  const nn = nBus * nBus;
  const gPtr = w.alloc(nn * 8);
  const bPtr = w.alloc(nn * 8);
  const vmPtr = w.alloc(nBus * 8);
  const vaPtr = w.alloc(nBus * 8);
  const pPtr = w.alloc(nBus * 8);
  const qPtr = w.alloc(nBus * 8);
  const hPtr = w.alloc(nn * 8);
  const nPtr = w.alloc(nn * 8);
  const mPtr = w.alloc(nn * 8);
  const lPtr = w.alloc(nn * 8);

  try {
    new Float64Array(w.memory.buffer, gPtr, nn).set(G);
    new Float64Array(w.memory.buffer, bPtr, nn).set(B);
    new Float64Array(w.memory.buffer, vmPtr, nBus).set(vm);
    new Float64Array(w.memory.buffer, vaPtr, nBus).set(va);
    w.opf_evalAcBalanceAndJac(nBus, gPtr, bPtr, vmPtr, vaPtr, pPtr, qPtr, hPtr, nPtr, mPtr, lPtr);

    const P = new Float64Array(nBus);
    const Q = new Float64Array(nBus);
    const dPdVa = new Float64Array(nn);
    const dPdVm = new Float64Array(nn);
    const dQdVa = new Float64Array(nn);
    const dQdVm = new Float64Array(nn);
    P.set(new Float64Array(w.memory.buffer, pPtr, nBus));
    Q.set(new Float64Array(w.memory.buffer, qPtr, nBus));
    dPdVa.set(new Float64Array(w.memory.buffer, hPtr, nn));
    dPdVm.set(new Float64Array(w.memory.buffer, nPtr, nn));
    dQdVa.set(new Float64Array(w.memory.buffer, mPtr, nn));
    dQdVm.set(new Float64Array(w.memory.buffer, lPtr, nn));
    return { P, Q, dPdVa, dPdVm, dQdVa, dQdVm };
  } finally {
    w.free(gPtr);
    w.free(bPtr);
    w.free(vmPtr);
    w.free(vaPtr);
    w.free(pPtr);
    w.free(qPtr);
    w.free(hPtr);
    w.free(nPtr);
    w.free(mPtr);
    w.free(lPtr);
  }
}

export function wasmSqpKktStep(
  n: number,
  nEq: number,
  H: Float64Array,
  J: Float64Array,
  grad: Float64Array,
  c: Float64Array,
  z: Float64Array,
  lb: Float64Array,
  ub: Float64Array,
  outD?: Float64Array,
  outLambda?: Float64Array,
): { d: Float64Array; lambda: Float64Array } | null {
  const w = getSimulateWasmSync();
  if (!w || typeof w.opt_sqp_kkt_step !== "function" || n <= 0 || nEq < 0) return null;
  if (H.length < n * n || grad.length < n || z.length < n || lb.length < n || ub.length < n) return null;
  if (nEq > 0 && (J.length < nEq * n || c.length < nEq)) return null;

  const hPtr = w.alloc(n * n * 8);
  const jPtr = nEq > 0 ? w.alloc(nEq * n * 8) : 0;
  const gPtr = w.alloc(n * 8);
  const cPtr = nEq > 0 ? w.alloc(nEq * 8) : 0;
  const zPtr = w.alloc(n * 8);
  const lbPtr = w.alloc(n * 8);
  const ubPtr = w.alloc(n * 8);
  const outDPtr = w.alloc(n * 8);
  const outLamPtr = nEq > 0 ? w.alloc(nEq * 8) : 0;

  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, hPtr, n * n).set(H.subarray(0, n * n));
    if (nEq > 0) {
      new Float64Array(buf, jPtr, nEq * n).set(J.subarray(0, nEq * n));
      new Float64Array(buf, cPtr, nEq).set(c.subarray(0, nEq));
    }
    new Float64Array(buf, gPtr, n).set(grad.subarray(0, n));
    new Float64Array(buf, zPtr, n).set(z.subarray(0, n));
    new Float64Array(buf, lbPtr, n).set(lb.subarray(0, n));
    new Float64Array(buf, ubPtr, n).set(ub.subarray(0, n));

    const ok = w.opt_sqp_kkt_step(n, nEq, hPtr, jPtr, gPtr, cPtr, zPtr, lbPtr, ubPtr, outDPtr, outLamPtr);
    if (ok !== 1) return null;

    const outBuf = w.memory.buffer;
    const d = outD && outD.length >= n ? outD : new Float64Array(n);
    const lambda = outLambda && outLambda.length >= nEq ? outLambda : new Float64Array(nEq);
    d.set(new Float64Array(outBuf, outDPtr, n));
    if (nEq > 0) {
      lambda.set(new Float64Array(outBuf, outLamPtr, nEq));
    }
    return { d, lambda };
  } finally {
    w.free(hPtr);
    if (jPtr) w.free(jPtr);
    w.free(gPtr);
    if (cPtr) w.free(cPtr);
    w.free(zPtr);
    w.free(lbPtr);
    w.free(ubPtr);
    w.free(outDPtr);
    if (outLamPtr) w.free(outLamPtr);
  }
}

export function wasmSqpBfgsUpdate(n: number, H: Float64Array, s: Float64Array, y: Float64Array): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.opt_sqp_bfgs_update !== "function" || n <= 0) return false;
  if (H.length < n * n || s.length < n || y.length < n) return false;

  const hPtr = w.alloc(n * n * 8);
  const sPtr = w.alloc(n * 8);
  const yPtr = w.alloc(n * 8);

  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, hPtr, n * n).set(H.subarray(0, n * n));
    new Float64Array(buf, sPtr, n).set(s.subarray(0, n));
    new Float64Array(buf, yPtr, n).set(y.subarray(0, n));

    const ok = w.opt_sqp_bfgs_update(n, hPtr, sPtr, yPtr);
    if (ok !== 1) return false;

    H.set(new Float64Array(w.memory.buffer, hPtr, n * n));
    return true;
  } finally {
    w.free(hPtr);
    w.free(sPtr);
    w.free(yPtr);
  }
}

export function wasmSpmvCsrF64(
  n: number,
  rowOffsets: Int32Array,
  colIndices: Int32Array,
  values: Float64Array,
  x: Float64Array,
  y: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.amg_spmvCsrF64 !== "function" || n <= 0) return false;
  const nnz = rowOffsets[n] ?? colIndices.length;
  const rowPtr = w.alloc((n + 1) * 4);
  const colPtr = w.alloc(Math.max(nnz, 1) * 4);
  const valPtr = w.alloc(Math.max(nnz, 1) * 8);
  const xPtr = w.alloc(n * 8);
  const yPtr = w.alloc(n * 8);
  try {
    const buf = w.memory.buffer;
    new Int32Array(buf, rowPtr, n + 1).set(rowOffsets.subarray(0, n + 1));
    if (nnz > 0) {
      new Int32Array(buf, colPtr, nnz).set(colIndices.subarray(0, nnz));
      new Float64Array(buf, valPtr, nnz).set(values.subarray(0, nnz));
    }
    new Float64Array(buf, xPtr, n).set(x.subarray(0, n));
    w.amg_spmvCsrF64(n, rowPtr, colPtr, valPtr, xPtr, yPtr);
    y.set(new Float64Array(w.memory.buffer, yPtr, n));
    return true;
  } finally {
    w.free(rowPtr);
    w.free(colPtr);
    w.free(valPtr);
    w.free(xPtr);
    w.free(yPtr);
  }
}

export function wasmSpmvCsrF32(
  n: number,
  rowOffsets: Int32Array,
  colIndices: Int32Array,
  values: Float32Array,
  x: Float32Array,
  y: Float32Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.amg_spmvCsrF32 !== "function" || n <= 0) return false;
  const nnz = rowOffsets[n] ?? colIndices.length;
  const rowPtr = w.alloc((n + 1) * 4);
  const colPtr = w.alloc(Math.max(nnz, 1) * 4);
  const valPtr = w.alloc(Math.max(nnz, 1) * 4);
  const xPtr = w.alloc(n * 4);
  const yPtr = w.alloc(n * 4);
  try {
    const buf = w.memory.buffer;
    new Int32Array(buf, rowPtr, n + 1).set(rowOffsets.subarray(0, n + 1));
    if (nnz > 0) {
      new Int32Array(buf, colPtr, nnz).set(colIndices.subarray(0, nnz));
      new Float32Array(buf, valPtr, nnz).set(values.subarray(0, nnz));
    }
    new Float32Array(buf, xPtr, n).set(x.subarray(0, n));
    w.amg_spmvCsrF32(n, rowPtr, colPtr, valPtr, xPtr, yPtr);
    y.set(new Float32Array(w.memory.buffer, yPtr, n));
    return true;
  } finally {
    w.free(rowPtr);
    w.free(colPtr);
    w.free(valPtr);
    w.free(xPtr);
    w.free(yPtr);
  }
}

export function wasmJacobiSmoothF64(
  n: number,
  rowOffsets: Int32Array,
  colIndices: Int32Array,
  values: Float64Array,
  invDiag: Float64Array,
  b: Float64Array,
  x: Float64Array,
  omega: number,
  sweeps: number,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.amg_jacobiSmoothF64 !== "function" || n <= 0) return false;
  const nnz = rowOffsets[n] ?? colIndices.length;
  const rowPtr = w.alloc((n + 1) * 4);
  const colPtr = w.alloc(Math.max(nnz, 1) * 4);
  const valPtr = w.alloc(Math.max(nnz, 1) * 8);
  const dPtr = w.alloc(n * 8);
  const bPtr = w.alloc(n * 8);
  const xPtr = w.alloc(n * 8);
  const resPtr = w.alloc(n * 8);
  try {
    const buf = w.memory.buffer;
    new Int32Array(buf, rowPtr, n + 1).set(rowOffsets.subarray(0, n + 1));
    if (nnz > 0) {
      new Int32Array(buf, colPtr, nnz).set(colIndices.subarray(0, nnz));
      new Float64Array(buf, valPtr, nnz).set(values.subarray(0, nnz));
    }
    new Float64Array(buf, dPtr, n).set(invDiag.subarray(0, n));
    new Float64Array(buf, bPtr, n).set(b.subarray(0, n));
    new Float64Array(buf, xPtr, n).set(x.subarray(0, n));
    w.amg_jacobiSmoothF64(n, rowPtr, colPtr, valPtr, dPtr, bPtr, xPtr, resPtr, omega, sweeps);
    x.set(new Float64Array(w.memory.buffer, xPtr, n));
    return true;
  } finally {
    w.free(rowPtr);
    w.free(colPtr);
    w.free(valPtr);
    w.free(dPtr);
    w.free(bPtr);
    w.free(xPtr);
    w.free(resPtr);
  }
}

export function wasmJacobiSmoothF32(
  n: number,
  rowOffsets: Int32Array,
  colIndices: Int32Array,
  values: Float32Array,
  diagInv: Float32Array,
  b: Float32Array,
  x: Float32Array,
  omega: number,
  sweeps: number,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.amg_jacobiSmoothF32 !== "function" || n <= 0) return false;
  const nnz = rowOffsets[n] ?? colIndices.length;
  const rowPtr = w.alloc((n + 1) * 4);
  const colPtr = w.alloc(Math.max(nnz, 1) * 4);
  const valPtr = w.alloc(Math.max(nnz, 1) * 4);
  const dPtr = w.alloc(n * 4);
  const bPtr = w.alloc(n * 4);
  const xPtr = w.alloc(n * 4);
  const resPtr = w.alloc(n * 4);
  try {
    const buf = w.memory.buffer;
    new Int32Array(buf, rowPtr, n + 1).set(rowOffsets.subarray(0, n + 1));
    if (nnz > 0) {
      new Int32Array(buf, colPtr, nnz).set(colIndices.subarray(0, nnz));
      new Float32Array(buf, valPtr, nnz).set(values.subarray(0, nnz));
    }
    new Float32Array(buf, dPtr, n).set(diagInv.subarray(0, n));
    new Float32Array(buf, bPtr, n).set(b.subarray(0, n));
    new Float32Array(buf, xPtr, n).set(x.subarray(0, n));
    w.amg_jacobiSmoothF32(n, rowPtr, colPtr, valPtr, dPtr, bPtr, xPtr, resPtr, omega, sweeps);
    x.set(new Float32Array(w.memory.buffer, xPtr, n));
    return true;
  } finally {
    w.free(rowPtr);
    w.free(colPtr);
    w.free(valPtr);
    w.free(dPtr);
    w.free(bPtr);
    w.free(xPtr);
    w.free(resPtr);
  }
}

export function wasmPcgJacobiSolve(
  n: number,
  rowOffsets: Int32Array,
  colIndices: Int32Array,
  values: Float64Array,
  invDiag: Float64Array,
  b: Float64Array,
  x: Float64Array,
  tol: number,
  maxIter: number,
): { x: Float64Array; iterations: number; residualNorm: number; converged: boolean } | null {
  const w = getSimulateWasmSync();
  if (!w || typeof w.amg_pcgJacobiSolve !== "function" || n <= 0) return null;
  const nnz = rowOffsets[n] ?? colIndices.length;
  const rowPtr = w.alloc((n + 1) * 4);
  const colPtr = w.alloc(Math.max(nnz, 1) * 4);
  const valPtr = w.alloc(Math.max(nnz, 1) * 8);
  const dPtr = w.alloc(n * 8);
  const bPtr = w.alloc(n * 8);
  const xPtr = w.alloc(n * 8);
  const metaPtr = w.alloc(16);
  try {
    const buf = w.memory.buffer;
    new Int32Array(buf, rowPtr, n + 1).set(rowOffsets.subarray(0, n + 1));
    if (nnz > 0) {
      new Int32Array(buf, colPtr, nnz).set(colIndices.subarray(0, nnz));
      new Float64Array(buf, valPtr, nnz).set(values.subarray(0, nnz));
    }
    new Float64Array(buf, dPtr, n).set(invDiag.subarray(0, n));
    new Float64Array(buf, bPtr, n).set(b.subarray(0, n));
    new Float64Array(buf, xPtr, n).set(x.subarray(0, n));
    const iterations = w.amg_pcgJacobiSolve(n, rowPtr, colPtr, valPtr, dPtr, bPtr, xPtr, tol, maxIter, metaPtr);
    const outBuf = w.memory.buffer;
    x.set(new Float64Array(outBuf, xPtr, n));
    const meta = new Float64Array(outBuf, metaPtr, 2);
    return {
      x,
      iterations,
      residualNorm: meta[0] ?? 0.0,
      converged: (meta[1] ?? 0.0) >= 0.5,
    };
  } finally {
    w.free(rowPtr);
    w.free(colPtr);
    w.free(valPtr);
    w.free(dPtr);
    w.free(bPtr);
    w.free(xPtr);
    w.free(metaPtr);
  }
}

export function wasmCfdComputeMaxWaveSpeed(
  totalCells: number,
  invDx: number,
  invDy: number,
  invDz: number,
  state: Float64Array,
  gamma: number,
  minRho: number,
  minP: number,
  viscous: boolean,
  gasConstantR: number,
  muRef: number,
  tRef: number,
  suthS: number,
  prandtl: number,
  invD2Sum: number,
): number | null {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_computeMaxWaveSpeed !== "function" || totalCells <= 0) return null;
  const n = state.length;
  const sPtr = w.alloc(n * 8);
  try {
    new Float64Array(w.memory.buffer, sPtr, n).set(state);
    return w.cfd_computeMaxWaveSpeed(
      totalCells,
      invDx,
      invDy,
      invDz,
      sPtr,
      gamma,
      minRho,
      minP,
      viscous ? 1 : 0,
      gasConstantR,
      muRef,
      tRef,
      suthS,
      prandtl,
      invD2Sum,
    );
  } finally {
    w.free(sPtr);
  }
}

export function wasmCfdEnforcePositivity(
  totalCells: number,
  nVars: number,
  gamma: number,
  minRho: number,
  minP: number,
  state: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_enforcePositivity !== "function" || totalCells <= 0) return false;
  const n = state.length;
  const sPtr = w.alloc(n * 8);
  try {
    new Float64Array(w.memory.buffer, sPtr, n).set(state);
    w.cfd_enforcePositivity(totalCells, nVars, gamma, minRho, minP, sPtr);
    state.set(new Float64Array(w.memory.buffer, sPtr, n));
    return true;
  } finally {
    w.free(sPtr);
  }
}

export function wasmCfdSspRk3Update(
  stage: 1 | 2 | 3,
  dt: number,
  u0: Float64Array,
  u1: Float64Array,
  state: Float64Array,
  rhs: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_sspRk3Update !== "function") return false;
  const n = u0.length;
  if (n <= 0) return false;
  const u0Ptr = w.alloc(n * 8);
  const u1Ptr = w.alloc(n * 8);
  const stPtr = stage === 3 ? w.alloc(n * 8) : 0;
  const outPtr = stage === 1 ? u1Ptr : stPtr || w.alloc(n * 8);
  const rhsPtr = w.alloc(n * 8);
  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, u0Ptr, n).set(u0);
    if (stage === 2) new Float64Array(buf, u1Ptr, n).set(u1);
    if (stage === 3) new Float64Array(buf, outPtr, n).set(state);
    new Float64Array(buf, rhsPtr, n).set(rhs);
    w.cfd_sspRk3Update(n, stage, dt, u0Ptr, u1Ptr, outPtr, rhsPtr);
    const target = stage === 1 ? u1 : state;
    target.set(new Float64Array(w.memory.buffer, stage === 1 ? u1Ptr : outPtr, n));
    return true;
  } finally {
    w.free(u0Ptr);
    w.free(u1Ptr);
    if (outPtr !== u1Ptr) w.free(outPtr);
    w.free(rhsPtr);
  }
}

export function wasmCfdHllcFluxSweep1D(
  nFaces: number,
  uL: Float64Array,
  uR: Float64Array,
  stride: number,
  nx: number,
  ny: number,
  nz: number,
  gamma: number,
  minRho: number,
  minP: number,
  hasSa: boolean,
  outFlux: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_hllcFluxSweep1D !== "function" || nFaces <= 0) return false;
  const len = nFaces * stride;
  const lPtr = w.alloc(len * 8);
  const rPtr = w.alloc(len * 8);
  const oPtr = w.alloc(len * 8);
  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, lPtr, len).set(uL.subarray(0, len));
    new Float64Array(buf, rPtr, len).set(uR.subarray(0, len));
    w.cfd_hllcFluxSweep1D(nFaces, lPtr, rPtr, stride, nx, ny, nz, gamma, minRho, minP, hasSa ? 1 : 0, oPtr);
    outFlux.set(new Float64Array(w.memory.buffer, oPtr, len));
    return true;
  } finally {
    w.free(lPtr);
    w.free(rPtr);
    w.free(oPtr);
  }
}

export function wasmCfdUnstructuredFaceFluxSweep(
  numCells: number,
  numFaces: number,
  fluxKind: 0 | 1 | 2,
  gamma: number,
  minRho: number,
  minP: number,
  entropyFixDelta: number,
  state: Float64Array | null,
  uL: Float64Array | null,
  uR: Float64Array | null,
  owner: Int32Array | Uint32Array,
  neighbor: Int32Array,
  nx: Float64Array,
  ny: Float64Array,
  nz: Float64Array,
  area: Float64Array,
  volumes: Float64Array | null,
  rhsOut: Float64Array,
  accumulate = false,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_unstructuredFaceFluxSweep !== "function" || numCells <= 0 || numFaces <= 0) return false;
  const usePairs = uL !== null && uR !== null;
  if (!usePairs && state === null) return false;

  const stateLen = numCells * 5;
  const pairLen = numFaces * 5;
  const statePtr = !usePairs ? w.alloc(stateLen * 8) : 0;
  const uLPtr = usePairs ? w.alloc(pairLen * 8) : 0;
  const uRPtr = usePairs ? w.alloc(pairLen * 8) : 0;
  const ownerPtr = w.alloc(numFaces * 4);
  const neighborPtr = w.alloc(numFaces * 4);
  const nxPtr = w.alloc(numFaces * 8);
  const nyPtr = w.alloc(numFaces * 8);
  const nzPtr = w.alloc(numFaces * 8);
  const areaPtr = w.alloc(numFaces * 8);
  const volPtr = volumes ? w.alloc(numCells * 8) : 0;
  const rhsPtr = w.alloc(stateLen * 8);

  try {
    const buf = w.memory.buffer;
    if (usePairs && uL && uR) {
      new Float64Array(buf, uLPtr, pairLen).set(uL.subarray(0, pairLen));
      new Float64Array(buf, uRPtr, pairLen).set(uR.subarray(0, pairLen));
    } else if (state) {
      new Float64Array(buf, statePtr, stateLen).set(state.subarray(0, stateLen));
    }
    new Int32Array(buf, ownerPtr, numFaces).set(owner.subarray(0, numFaces));
    new Int32Array(buf, neighborPtr, numFaces).set(neighbor.subarray(0, numFaces));
    new Float64Array(buf, nxPtr, numFaces).set(nx.subarray(0, numFaces));
    new Float64Array(buf, nyPtr, numFaces).set(ny.subarray(0, numFaces));
    new Float64Array(buf, nzPtr, numFaces).set(nz.subarray(0, numFaces));
    new Float64Array(buf, areaPtr, numFaces).set(area.subarray(0, numFaces));
    if (volumes && volPtr !== 0) {
      new Float64Array(buf, volPtr, numCells).set(volumes.subarray(0, numCells));
    }
    const rhsView = new Float64Array(buf, rhsPtr, stateLen);
    if (accumulate) {
      rhsView.set(rhsOut.subarray(0, stateLen));
    } else {
      rhsView.fill(0.0);
    }

    w.cfd_unstructuredFaceFluxSweep(
      numCells,
      numFaces,
      fluxKind,
      gamma,
      minRho,
      minP,
      entropyFixDelta,
      statePtr,
      uLPtr,
      uRPtr,
      ownerPtr,
      neighborPtr,
      nxPtr,
      nyPtr,
      nzPtr,
      areaPtr,
      volPtr,
      rhsPtr,
    );

    rhsOut.set(new Float64Array(w.memory.buffer, rhsPtr, stateLen));
    return true;
  } finally {
    if (statePtr !== 0) w.free(statePtr);
    if (uLPtr !== 0) w.free(uLPtr);
    if (uRPtr !== 0) w.free(uRPtr);
    w.free(ownerPtr);
    w.free(neighborPtr);
    w.free(nxPtr);
    w.free(nyPtr);
    w.free(nzPtr);
    w.free(areaPtr);
    if (volPtr !== 0) w.free(volPtr);
    w.free(rhsPtr);
  }
}

export function wasmCfdUnstructuredComputeResidual(
  numCells: number,
  numInternalFaces: number,
  numBoundaryFaces: number,
  fluxKind: 0 | 1 | 2,
  gamma: number,
  minRho: number,
  minP: number,
  entropyFixDelta: number,
  state: Float64Array,
  musclUL: Float64Array | null,
  musclUR: Float64Array | null,
  intLeft: Int32Array | Uint32Array,
  intRight: Int32Array | Uint32Array,
  intNx: Float64Array,
  intNy: Float64Array,
  intNz: Float64Array,
  intArea: Float64Array,
  bndCell: Int32Array | Uint32Array,
  bndNx: Float64Array,
  bndNy: Float64Array,
  bndNz: Float64Array,
  bndArea: Float64Array,
  bndTypeCode: Uint8Array,
  farfieldConserved: Float64Array | null,
  inletConserved: Float64Array | null,
  outletPressure: number | null,
  volumes: Float64Array,
  rhsOut: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (
    !w ||
    typeof w.cfd_unstructuredFaceFluxSweep !== "function" ||
    typeof w.cfd_unstructuredBoundaryFluxSweep !== "function" ||
    numCells <= 0
  ) {
    return false;
  }

  const stateLen = numCells * 5;
  const hasInt = numInternalFaces > 0;
  const hasBnd = numBoundaryFaces > 0;
  const useMusclPairs = hasInt && musclUL !== null && musclUR !== null;

  const statePtr = w.alloc(stateLen * 8);
  const volPtr = w.alloc(numCells * 8);
  const rhsPtr = w.alloc(stateLen * 8);

  const uLPtr = useMusclPairs ? w.alloc(numInternalFaces * 5 * 8) : 0;
  const uRPtr = useMusclPairs ? w.alloc(numInternalFaces * 5 * 8) : 0;
  const intLeftPtr = hasInt ? w.alloc(numInternalFaces * 4) : 0;
  const intRightPtr = hasInt ? w.alloc(numInternalFaces * 4) : 0;
  const intNxPtr = hasInt ? w.alloc(numInternalFaces * 8) : 0;
  const intNyPtr = hasInt ? w.alloc(numInternalFaces * 8) : 0;
  const intNzPtr = hasInt ? w.alloc(numInternalFaces * 8) : 0;
  const intAreaPtr = hasInt ? w.alloc(numInternalFaces * 8) : 0;

  const bndCellPtr = hasBnd ? w.alloc(numBoundaryFaces * 4) : 0;
  const bndNxPtr = hasBnd ? w.alloc(numBoundaryFaces * 8) : 0;
  const bndNyPtr = hasBnd ? w.alloc(numBoundaryFaces * 8) : 0;
  const bndNzPtr = hasBnd ? w.alloc(numBoundaryFaces * 8) : 0;
  const bndAreaPtr = hasBnd ? w.alloc(numBoundaryFaces * 8) : 0;
  const bndTypePtr = hasBnd ? w.alloc(numBoundaryFaces) : 0;
  const farfieldPtr = farfieldConserved ? w.alloc(5 * 8) : 0;
  const inletPtr = inletConserved ? w.alloc(5 * 8) : 0;

  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, statePtr, stateLen).set(state.subarray(0, stateLen));
    new Float64Array(buf, volPtr, numCells).set(volumes.subarray(0, numCells));
    new Float64Array(buf, rhsPtr, stateLen).fill(0.0);

    if (hasInt) {
      if (useMusclPairs && musclUL && musclUR) {
        const pairLen = numInternalFaces * 5;
        new Float64Array(buf, uLPtr, pairLen).set(musclUL.subarray(0, pairLen));
        new Float64Array(buf, uRPtr, pairLen).set(musclUR.subarray(0, pairLen));
      }
      new Int32Array(buf, intLeftPtr, numInternalFaces).set(intLeft.subarray(0, numInternalFaces));
      new Int32Array(buf, intRightPtr, numInternalFaces).set(intRight.subarray(0, numInternalFaces));
      new Float64Array(buf, intNxPtr, numInternalFaces).set(intNx.subarray(0, numInternalFaces));
      new Float64Array(buf, intNyPtr, numInternalFaces).set(intNy.subarray(0, numInternalFaces));
      new Float64Array(buf, intNzPtr, numInternalFaces).set(intNz.subarray(0, numInternalFaces));
      new Float64Array(buf, intAreaPtr, numInternalFaces).set(intArea.subarray(0, numInternalFaces));
    }

    if (hasBnd) {
      new Int32Array(buf, bndCellPtr, numBoundaryFaces).set(bndCell.subarray(0, numBoundaryFaces));
      new Float64Array(buf, bndNxPtr, numBoundaryFaces).set(bndNx.subarray(0, numBoundaryFaces));
      new Float64Array(buf, bndNyPtr, numBoundaryFaces).set(bndNy.subarray(0, numBoundaryFaces));
      new Float64Array(buf, bndNzPtr, numBoundaryFaces).set(bndNz.subarray(0, numBoundaryFaces));
      new Float64Array(buf, bndAreaPtr, numBoundaryFaces).set(bndArea.subarray(0, numBoundaryFaces));
      new Uint8Array(buf, bndTypePtr, numBoundaryFaces).set(bndTypeCode.subarray(0, numBoundaryFaces));
    }
    if (farfieldConserved && farfieldPtr !== 0) {
      new Float64Array(buf, farfieldPtr, 5).set(farfieldConserved.subarray(0, 5));
    }
    if (inletConserved && inletPtr !== 0) {
      new Float64Array(buf, inletPtr, 5).set(inletConserved.subarray(0, 5));
    }

    if (hasInt) {
      w.cfd_unstructuredFaceFluxSweep(
        numCells,
        numInternalFaces,
        fluxKind,
        gamma,
        minRho,
        minP,
        entropyFixDelta,
        statePtr,
        uLPtr,
        uRPtr,
        intLeftPtr,
        intRightPtr,
        intNxPtr,
        intNyPtr,
        intNzPtr,
        intAreaPtr,
        hasBnd ? 0 : volPtr,
        rhsPtr,
      );
    }

    if (hasBnd) {
      w.cfd_unstructuredBoundaryFluxSweep(
        numCells,
        numBoundaryFaces,
        fluxKind,
        gamma,
        minRho,
        minP,
        entropyFixDelta,
        statePtr,
        bndCellPtr,
        bndNxPtr,
        bndNyPtr,
        bndNzPtr,
        bndAreaPtr,
        bndTypePtr,
        farfieldConserved ? 1 : 0,
        farfieldPtr,
        inletConserved ? 1 : 0,
        inletPtr,
        outletPressure !== null ? 1 : 0,
        outletPressure ?? 0.0,
        volPtr,
        rhsPtr,
      );
    }

    rhsOut.set(new Float64Array(w.memory.buffer, rhsPtr, stateLen));
    return true;
  } finally {
    w.free(statePtr);
    w.free(volPtr);
    w.free(rhsPtr);
    if (uLPtr !== 0) w.free(uLPtr);
    if (uRPtr !== 0) w.free(uRPtr);
    if (intLeftPtr !== 0) w.free(intLeftPtr);
    if (intRightPtr !== 0) w.free(intRightPtr);
    if (intNxPtr !== 0) w.free(intNxPtr);
    if (intNyPtr !== 0) w.free(intNyPtr);
    if (intNzPtr !== 0) w.free(intNzPtr);
    if (intAreaPtr !== 0) w.free(intAreaPtr);
    if (bndCellPtr !== 0) w.free(bndCellPtr);
    if (bndNxPtr !== 0) w.free(bndNxPtr);
    if (bndNyPtr !== 0) w.free(bndNyPtr);
    if (bndNzPtr !== 0) w.free(bndNzPtr);
    if (bndAreaPtr !== 0) w.free(bndAreaPtr);
    if (bndTypePtr !== 0) w.free(bndTypePtr);
    if (farfieldPtr !== 0) w.free(farfieldPtr);
    if (inletPtr !== 0) w.free(inletPtr);
  }
}

export function wasmCfdDgRusanovFluxBatch(
  nFaces: number,
  uL: Float64Array,
  uR: Float64Array,
  stride: number,
  nx: number,
  ny: number,
  nz: number,
  gamma: number,
  minRho: number,
  minP: number,
  outFlux: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_dgRusanovFluxBatch !== "function" || nFaces <= 0) return false;
  const len = nFaces * stride;
  const lPtr = w.alloc(len * 8);
  const rPtr = w.alloc(len * 8);
  const oPtr = w.alloc(len * 8);
  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, lPtr, len).set(uL.subarray(0, len));
    new Float64Array(buf, rPtr, len).set(uR.subarray(0, len));
    w.cfd_dgRusanovFluxBatch(nFaces, lPtr, rPtr, stride, nx, ny, nz, gamma, minRho, minP, oPtr);
    outFlux.set(new Float64Array(w.memory.buffer, oPtr, len));
    return true;
  } finally {
    w.free(lPtr);
    w.free(rPtr);
    w.free(oPtr);
  }
}

export function wasmCfdDgLagrangeDerivContract(
  nLines: number,
  n1: number,
  nVars: number,
  diffMatrix: Float64Array,
  lineFlux: Float64Array,
  numFluxL: Float64Array,
  numFluxR: Float64Array,
  invW0: number,
  invWn: number,
  scale: number,
  outRhs: Float64Array,
  accumulate = true,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_dgLagrangeDerivContract !== "function" || nLines <= 0 || n1 <= 0 || nVars <= 0) {
    return false;
  }
  const fluxLen = nLines * nVars * n1;
  const ifaceLen = nLines * nVars;
  const dPtr = w.alloc(n1 * n1 * 8);
  const lfPtr = w.alloc(fluxLen * 8);
  const nflPtr = w.alloc(ifaceLen * 8);
  const nfrPtr = w.alloc(ifaceLen * 8);
  const outPtr = w.alloc(fluxLen * 8);
  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, dPtr, n1 * n1).set(diffMatrix.subarray(0, n1 * n1));
    new Float64Array(buf, lfPtr, fluxLen).set(lineFlux.subarray(0, fluxLen));
    new Float64Array(buf, nflPtr, ifaceLen).set(numFluxL.subarray(0, ifaceLen));
    new Float64Array(buf, nfrPtr, ifaceLen).set(numFluxR.subarray(0, ifaceLen));
    const outView = new Float64Array(buf, outPtr, fluxLen);
    if (accumulate) {
      outView.set(outRhs.subarray(0, fluxLen));
    } else {
      outView.fill(0.0);
    }
    w.cfd_dgLagrangeDerivContract(nLines, n1, nVars, dPtr, lfPtr, nflPtr, nfrPtr, invW0, invWn, scale, outPtr);
    outRhs.set(new Float64Array(w.memory.buffer, outPtr, fluxLen));
    return true;
  } finally {
    w.free(dPtr);
    w.free(lfPtr);
    w.free(nflPtr);
    w.free(nfrPtr);
    w.free(outPtr);
  }
}

export function wasmCfdDgVolumeFluxDeriv3D(
  nx: number,
  ny: number,
  nz: number,
  dx: number,
  dy: number,
  dz: number,
  n1: number,
  is3D: boolean,
  fluxKind: 0 | 1,
  bcX: 0 | 1,
  bcY: 0 | 1,
  bcZ: 0 | 1,
  gamma: number,
  minRho: number,
  minP: number,
  diffMatrix: Float64Array,
  gllWeights: Float64Array,
  state: Float64Array,
  rhsOut: Float64Array,
): boolean {
  const w = getSimulateWasmSync();
  if (!w || typeof w.cfd_dgVolumeFluxDeriv3D !== "function" || nx <= 0 || ny <= 0 || nz <= 0 || n1 <= 0) {
    return false;
  }
  const len = state.length;
  if (len <= 0 || rhsOut.length < len) return false;

  const dPtr = w.alloc(n1 * n1 * 8);
  const wPtr = w.alloc(n1 * 8);
  const sPtr = w.alloc(len * 8);
  const rPtr = w.alloc(len * 8);
  try {
    const buf = w.memory.buffer;
    new Float64Array(buf, dPtr, n1 * n1).set(diffMatrix.subarray(0, n1 * n1));
    new Float64Array(buf, wPtr, n1).set(gllWeights.subarray(0, n1));
    new Float64Array(buf, sPtr, len).set(state.subarray(0, len));
    w.cfd_dgVolumeFluxDeriv3D(
      nx,
      ny,
      nz,
      dx,
      dy,
      dz,
      n1,
      is3D ? 1 : 0,
      fluxKind,
      bcX,
      bcY,
      bcZ,
      gamma,
      minRho,
      minP,
      dPtr,
      wPtr,
      sPtr,
      rPtr,
    );
    rhsOut.set(new Float64Array(w.memory.buffer, rPtr, len));
    return true;
  } finally {
    w.free(dPtr);
    w.free(wPtr);
    w.free(sPtr);
    w.free(rPtr);
  }
}

export function wasmNilssModifiedGramSchmidtQR(
  columns: Float64Array[],
): { Q: Float64Array[]; R: Float64Array } | null {
  const w = getSimulateWasmSync();
  const m = columns.length;
  const n = m > 0 ? columns[0]!.length : 0;
  if (!w || typeof w.nilss_modifiedGramSchmidtQR !== "function") return null;
  if (m === 0) return { Q: [], R: new Float64Array(0) };

  const qPtr = w.alloc(Math.max(n * m, 1) * 8);
  const rPtr = w.alloc(m * m * 8);
  try {
    const buf = w.memory.buffer;
    if (n > 0) {
      const qView = new Float64Array(buf, qPtr, n * m);
      for (let j = 0; j < m; j++) {
        qView.set(columns[j]!, j * n);
      }
    }
    const ok = w.nilss_modifiedGramSchmidtQR(qPtr, rPtr, n, m);
    if (ok === 0) return null;

    const outBuf = w.memory.buffer;
    const Q: Float64Array[] = new Array(m);
    if (n > 0) {
      const qOut = new Float64Array(outBuf, qPtr, n * m);
      for (let j = 0; j < m; j++) {
        const col = new Float64Array(n);
        col.set(qOut.subarray(j * n, (j + 1) * n));
        Q[j] = col;
      }
    } else {
      for (let j = 0; j < m; j++) {
        Q[j] = new Float64Array(0);
      }
    }
    const R = new Float64Array(m * m);
    R.set(new Float64Array(outBuf, rPtr, m * m));
    return { Q, R };
  } finally {
    w.free(qPtr);
    w.free(rPtr);
  }
}

export function wasmNilssSolveBlockTridiagonal(
  L: (Float64Array | null)[],
  D: Float64Array[],
  U: (Float64Array | null)[],
  rhs: Float64Array[],
  m: number,
): Float64Array[] | null {
  const w = getSimulateWasmSync();
  const numBlocks = D.length;
  if (!w || typeof w.nilss_solveBlockTridiagonal !== "function" || m <= 0) return null;
  if (numBlocks === 0) return [];

  const mm = m * m;
  const totalMatLen = numBlocks * mm;
  const totalVecLen = numBlocks * m;
  const aPtr = w.alloc(totalMatLen * 8);
  const bPtr = w.alloc(totalMatLen * 8);
  const cPtr = w.alloc(totalMatLen * 8);
  const dPtr = w.alloc(totalVecLen * 8);
  const xPtr = w.alloc(totalVecLen * 8);

  try {
    const buf = w.memory.buffer;
    const aView = new Float64Array(buf, aPtr, totalMatLen);
    const bView = new Float64Array(buf, bPtr, totalMatLen);
    const cView = new Float64Array(buf, cPtr, totalMatLen);
    const dView = new Float64Array(buf, dPtr, totalVecLen);
    aView.fill(0.0);
    cView.fill(0.0);

    for (let i = 0; i < numBlocks; i++) {
      if (i > 0 && L[i]) {
        aView.set(L[i]!.subarray(0, mm), i * mm);
      }
      bView.set(D[i]!.subarray(0, mm), i * mm);
      if (i < numBlocks - 1 && U[i]) {
        cView.set(U[i]!.subarray(0, mm), i * mm);
      }
      dView.set(rhs[i]!.subarray(0, m), i * m);
    }

    const ok = w.nilss_solveBlockTridiagonal(aPtr, bPtr, cPtr, dPtr, xPtr, numBlocks, m);
    if (ok === 0) return null;

    const outBuf = w.memory.buffer;
    const xView = new Float64Array(outBuf, xPtr, totalVecLen);
    const x: Float64Array[] = new Array(numBlocks);
    for (let i = 0; i < numBlocks; i++) {
      const xi = new Float64Array(m);
      xi.set(xView.subarray(i * m, (i + 1) * m));
      x[i] = xi;
    }
    return x;
  } finally {
    w.free(aPtr);
    w.free(bPtr);
    w.free(cPtr);
    w.free(dPtr);
    w.free(xPtr);
  }
}



