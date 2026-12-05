/* SPDX-License-Identifier: AGPL-3.0-or-later */

/**
 * SUNDIALS WASM entry points.
 * Provides simplified C functions callable from JavaScript via Emscripten ccall()
 * or direct exports (_cvode_init_advanced, _cvode_init, _cvode_step, etc.).
 * Supports Dense, Banded, KLU Sparse (with CVodeSetJacFn), and SPGMR linear solvers.
 */
#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include <sunmatrix/sunmatrix_dense.h>
#include <sunlinsol/sunlinsol_dense.h>
#include <sunmatrix/sunmatrix_band.h>
#include <sunlinsol/sunlinsol_band.h>
#include <sunmatrix/sunmatrix_sparse.h>
#include <sunlinsol/sunlinsol_klu.h>
#include <sunlinsol/sunlinsol_spgmr.h>
#include "sundials-interface.c"

/* Type for the WASM callbacks */
typedef int (*wasm_rhs_fn)(double t, double* y, double* ydot, void* user_data);
typedef int (*wasm_event_fn)(double t, double* y, double* gout, void* user_data);
typedef int (*wasm_jac_fn)(double t, double* y, int* colptrs, int* rowvals, double* data, void* user_data);

static wasm_rhs_fn g_wasm_rhs = NULL;
static wasm_event_fn g_wasm_event = NULL;
static int g_n_states = 0;
static double* g_states_buf = NULL;
static double* g_derivatives_buf = NULL;
static double g_time = 0.0;

static void wasm_get_derivatives(void* inst) {
    (void)inst;
    if (g_wasm_rhs) {
        g_wasm_rhs(g_time, g_states_buf, g_derivatives_buf, NULL);
    }
}

static void wasm_get_event_indicators(void* inst, double* indicators) {
    (void)inst;
    if (g_wasm_event) {
        g_wasm_event(g_time, g_states_buf, indicators, NULL);
    }
}

int sundials_cvode_wasm(
    int n, double t0, double* y0, int rhs_fn_ptr,
    double* output_times, int n_outputs, int event_fn_ptr,
    int n_events,
    double atol, double rtol, int max_steps, double max_step, double initial_step,
    double* result_times, double* result_states, double* stats
) {
    g_n_states = n;
    g_states_buf = (double*)malloc((size_t)n * sizeof(double));
    g_derivatives_buf = (double*)malloc((size_t)n * sizeof(double));

    if (!g_states_buf || !g_derivatives_buf) {
        stats[3] = -1;
        free(g_states_buf);
        free(g_derivatives_buf);
        g_states_buf = NULL;
        g_derivatives_buf = NULL;
        return -1;
    }

    memcpy(g_states_buf, y0, (size_t)n * sizeof(double));
    g_wasm_rhs = (wasm_rhs_fn)(long)rhs_fn_ptr;
    g_wasm_event = event_fn_ptr ? (wasm_event_fn)(long)event_fn_ptr : NULL;
    g_time = t0;

    SundialsModelCallbacks cb;
    memset(&cb, 0, sizeof(cb));
    cb.model_instance = NULL;
    cb.n_states = n;
    cb.n_event_indicators = n_events;
    cb.get_derivatives = wasm_get_derivatives;
    cb.get_event_indicators = n_events > 0 ? wasm_get_event_indicators : NULL;
    cb.get_jacobian_sparse = NULL;
    cb.nnz = 0;
    cb.states = g_states_buf;
    cb.derivatives = g_derivatives_buf;
    cb.time_ptr = &g_time;

    SundialsOptions opts;
    sundials_options_defaults(&opts);
    opts.atol = atol;
    opts.rtol = rtol;
    opts.max_steps = max_steps;
    if (max_step > 0) opts.max_step = max_step;
    if (initial_step > 0) opts.initial_step = initial_step;

    SundialsResult result;
    sundials_cvode_run(&cb, t0, y0, output_times, n_outputs, &opts, &result);

    if (result.status >= 0) {
        for (int k = 0; k < result.n_points; k++) {
            result_times[k] = result.times[k];
            for (int i = 0; i < n; i++) {
                result_states[k * n + i] = result.states[k * n + i];
            }
        }
    }

    stats[0] = (double)result.n_feval;
    stats[1] = (double)result.n_jeval;
    stats[2] = (double)result.n_steps;
    stats[3] = (double)result.status;

    sundials_result_free(&result);
    free(g_states_buf);
    free(g_derivatives_buf);
    g_states_buf = NULL;
    g_derivatives_buf = NULL;
    g_wasm_rhs = NULL;
    g_wasm_event = NULL;

    return result.status;
}

/* KINSOL WASM entry */
typedef int (*wasm_res_fn)(double* z, double* fval, void* user_data);
static wasm_res_fn g_wasm_res = NULL;
static int g_kinsol_n = 0;

static void wasm_kinsol_residual(void* inst) {
    (void)inst;
}

int sundials_kinsol_wasm(
    int n, double* z0, int res_fn_ptr,
    double atol, double rtol, double* status_out
) {
    g_kinsol_n = n;
    g_wasm_res = (wasm_res_fn)(long)res_fn_ptr;

    SundialsModelCallbacks cb;
    memset(&cb, 0, sizeof(cb));
    cb.model_instance = NULL;
    cb.n_states = n;
    cb.states = z0;
    cb.derivatives = (double*)calloc((size_t)n, sizeof(double));
    cb.time_ptr = NULL;
    cb.get_derivatives = wasm_kinsol_residual;

    SundialsOptions opts;
    sundials_options_defaults(&opts);
    opts.atol = atol;
    opts.rtol = rtol;

    int status = sundials_kinsol_solve(&cb, z0, n, &opts);
    *status_out = (double)status;

    free(cb.derivatives);
    g_wasm_res = NULL;

    return status;
}

/* Step-by-step stateful CVODE context wrapper */
typedef struct {
    SUNContext sunctx;
    void* cvode_mem;
    N_Vector y;
    SUNMatrix A;
    SUNLinearSolver LS;
    wasm_rhs_fn rhs_fn;
    wasm_event_fn event_fn;
    wasm_jac_fn jac_fn;
    int n_states;
    int n_events;
    int solver_type; /* 1=dense, 2=band, 3=klu, 4=spgmr */
    int jac_registered;
    sunindextype last_nnz;
    sunindextype* prev_colptrs;
    sunindextype* prev_rowvals;
    sunindextype prev_row_cap;
    int klu_analyzed;
} CvodeStepContext;

static int cvode_step_rhs_wrapper(sunrealtype t, N_Vector y, N_Vector ydot, void* user_data) {
    CvodeStepContext* ctx = (CvodeStepContext*)user_data;
    double* y_data = N_VGetArrayPointer(y);
    double* ydot_data = N_VGetArrayPointer(ydot);
    return ctx->rhs_fn((double)t, y_data, ydot_data, NULL);
}

static int cvode_step_root_wrapper(sunrealtype t, N_Vector y, sunrealtype* gout, void* user_data) {
    CvodeStepContext* ctx = (CvodeStepContext*)user_data;
    if (ctx->event_fn && ctx->n_events > 0) {
        double* y_data = N_VGetArrayPointer(y);
        return ctx->event_fn((double)t, y_data, (double*)gout, NULL);
    }
    return 0;
}

static int cvode_step_jac_wrapper(
    sunrealtype t, N_Vector y, N_Vector fy,
    SUNMatrix J, void* user_data,
    N_Vector tmp1, N_Vector tmp2, N_Vector tmp3
) {
    CvodeStepContext* ctx = (CvodeStepContext*)user_data;
    (void)fy; (void)tmp1; (void)tmp2; (void)tmp3;
    if (!ctx->jac_fn) return -1;
    double* y_data = N_VGetArrayPointer(y);
    sunindextype* colptrs = SUNSparseMatrix_IndexPointers(J);
    sunindextype* rowvals = SUNSparseMatrix_IndexValues(J);
    sunrealtype* data = SUNSparseMatrix_Data(J);
    return ctx->jac_fn((double)t, y_data, (int*)colptrs, (int*)rowvals, (double*)data, NULL);
}

static int cvode_step_sparse_fd_jac(
    sunrealtype t, N_Vector y, N_Vector fy,
    SUNMatrix J, void* user_data,
    N_Vector tmp1, N_Vector tmp2, N_Vector tmp3
) {
    CvodeStepContext* ctx = (CvodeStepContext*)user_data;
    int n = ctx->n_states;
    double* y_data = N_VGetArrayPointer(y);
    double* fy_data = N_VGetArrayPointer(fy);
    double* y_pert = N_VGetArrayPointer(tmp1);
    double* fy_pert = N_VGetArrayPointer(tmp2);
    (void)tmp3;

    memcpy(y_pert, y_data, (size_t)n * sizeof(double));

    sunindextype capacity = SUNSparseMatrix_NNZ(J);
    sunindextype* colptrs = SUNSparseMatrix_IndexPointers(J);
    sunindextype* rowvals = SUNSparseMatrix_IndexValues(J);
    sunrealtype* data = SUNSparseMatrix_Data(J);

    const double sqrt_eps = 1.4901161193847656e-8;
    sunindextype nnz = 0;

    for (int j = 0; j < n; j++) {
        colptrs[j] = nnz;
        double yj = y_data[j];
        double abs_yj = fabs(yj);
        double h = sqrt_eps * (abs_yj > 1.0 ? abs_yj : 1.0);
        y_pert[j] = yj + h;
        int rc = ctx->rhs_fn((double)t, y_pert, fy_pert, NULL);
        y_pert[j] = yj;
        if (rc != 0) return rc;

        double inv_h = 1.0 / h;
        for (int i = 0; i < n; i++) {
            double df = (fy_pert[i] - fy_data[i]) * inv_h;
            if (df != 0.0) {
                if (nnz >= capacity) {
                    sunindextype new_cap = capacity * 2 + n;
                    if (new_cap < nnz + 1) new_cap = nnz + n;
                    if (SUNSparseMatrix_Reallocate(J, new_cap) != 0) {
                        return -1;
                    }
                    capacity = SUNSparseMatrix_NNZ(J);
                    colptrs = SUNSparseMatrix_IndexPointers(J);
                    rowvals = SUNSparseMatrix_IndexValues(J);
                    data = SUNSparseMatrix_Data(J);
                }
                rowvals[nnz] = (sunindextype)i;
                data[nnz] = (sunrealtype)df;
                nnz++;
            }
        }
    }
    colptrs[n] = nnz;

    /* Detect CSC structure change after initial KLU symbolic analysis and trigger ReInit */
    int pattern_changed = 0;
    if (!ctx->klu_analyzed) {
        ctx->klu_analyzed = 1;
    } else if (nnz != ctx->last_nnz) {
        pattern_changed = 1;
    } else if (ctx->prev_colptrs && memcmp(ctx->prev_colptrs, colptrs, (size_t)(n + 1) * sizeof(sunindextype)) != 0) {
        pattern_changed = 1;
    } else if (nnz > 0 && ctx->prev_rowvals && memcmp(ctx->prev_rowvals, rowvals, (size_t)nnz * sizeof(sunindextype)) != 0) {
        pattern_changed = 1;
    }

    if (pattern_changed && ctx->LS) {
        SUNLinSol_KLUReInit(ctx->LS, J, nnz, SUNKLU_REINIT_PARTIAL);
    }

    if (!ctx->prev_colptrs) {
        ctx->prev_colptrs = (sunindextype*)malloc((size_t)(n + 1) * sizeof(sunindextype));
    }
    if (ctx->prev_colptrs) {
        memcpy(ctx->prev_colptrs, colptrs, (size_t)(n + 1) * sizeof(sunindextype));
    }
    if (nnz > ctx->prev_row_cap) {
        sunindextype* new_rows = (sunindextype*)realloc(ctx->prev_rowvals, (size_t)nnz * sizeof(sunindextype));
        if (new_rows) {
            ctx->prev_rowvals = new_rows;
            ctx->prev_row_cap = nnz;
        }
    }
    if (nnz > 0 && ctx->prev_rowvals && ctx->prev_row_cap >= nnz) {
        memcpy(ctx->prev_rowvals, rowvals, (size_t)nnz * sizeof(sunindextype));
    }
    ctx->last_nnz = nnz;

    return 0;
}

CvodeStepContext* cvode_init_advanced(
    int n_states,
    int solver_type, /* 0=auto, 1=dense, 2=band, 3=klu, 4=spgmr */
    int mu,
    int ml,
    int nnz,
    int jac_fn_ptr,
    double t0,
    double* y0,
    int rhs_fn_ptr,
    int n_events,
    int event_fn_ptr,
    double rtol,
    double atol
) {
    CvodeStepContext* ctx = (CvodeStepContext*)calloc(1, sizeof(CvodeStepContext));
    if (!ctx) return NULL;

    ctx->n_states = n_states;
    ctx->n_events = n_events;
    ctx->rhs_fn = (wasm_rhs_fn)(long)rhs_fn_ptr;
    ctx->event_fn = event_fn_ptr ? (wasm_event_fn)(long)event_fn_ptr : NULL;
    ctx->jac_fn = jac_fn_ptr ? (wasm_jac_fn)(long)jac_fn_ptr : NULL;

    if (SUNContext_Create(SUN_COMM_NULL, &ctx->sunctx) != 0) {
        free(ctx);
        return NULL;
    }

    ctx->y = N_VNew_Serial(n_states, ctx->sunctx);
    if (!ctx->y) {
        SUNContext_Free(&ctx->sunctx);
        free(ctx);
        return NULL;
    }

    double* y_data = N_VGetArrayPointer(ctx->y);
    for (int i = 0; i < n_states; i++) {
        y_data[i] = y0[i];
    }

    ctx->cvode_mem = CVodeCreate(CV_BDF, ctx->sunctx);
    if (!ctx->cvode_mem) {
        N_VDestroy(ctx->y);
        SUNContext_Free(&ctx->sunctx);
        free(ctx);
        return NULL;
    }

    CVodeInit(ctx->cvode_mem, cvode_step_rhs_wrapper, (sunrealtype)t0, ctx->y);
    CVodeSStolerances(ctx->cvode_mem, (sunrealtype)rtol, (sunrealtype)atol);
    CVodeSetUserData(ctx->cvode_mem, ctx);
    CVodeSetMaxNumSteps(ctx->cvode_mem, 50000);

    /* Auto-select linear solver: dense for small (<24), banded if narrow band, else KLU sparse */
    if (solver_type == 0) {
        if (n_states < 24) {
            solver_type = 1; /* Dense */
        } else if (mu > 0 && ml > 0 && (mu + ml) < n_states / 3 && (mu + ml) < 100) {
            solver_type = 2; /* Banded */
        } else {
            solver_type = 3; /* KLU sparse direct */
        }
    }

    if (solver_type == 2) {
        ctx->A = SUNBandMatrix(n_states, mu, ml, ctx->sunctx);
        if (ctx->A) ctx->LS = SUNLinSol_Band(ctx->y, ctx->A, ctx->sunctx);
    } else if (solver_type == 3) {
        int default_nnz = n_states <= 256 ? (n_states * n_states) : (16 * n_states);
        int actual_nnz = nnz > 0 ? nnz : default_nnz;
        if (actual_nnz < n_states) actual_nnz = n_states;
        ctx->A = SUNSparseMatrix(n_states, n_states, actual_nnz, CSC_MAT, ctx->sunctx);
        if (ctx->A) ctx->LS = SUNLinSol_KLU(ctx->y, ctx->A, ctx->sunctx);
        if (!ctx->LS) {
            if (ctx->A) {
                SUNMatDestroy(ctx->A);
                ctx->A = NULL;
            }
            solver_type = 1;
        }
    } else if (solver_type == 4) {
        ctx->A = NULL;
        ctx->LS = SUNLinSol_SPGMR(ctx->y, SUN_PREC_NONE, 5, ctx->sunctx);
    }

    if (solver_type == 1 || (!ctx->LS && solver_type != 4)) {
        solver_type = 1;
        ctx->A = SUNDenseMatrix(n_states, n_states, ctx->sunctx);
        if (ctx->A) ctx->LS = SUNLinSol_Dense(ctx->y, ctx->A, ctx->sunctx);
    }

    ctx->solver_type = solver_type;

    if (ctx->LS) {
        CVodeSetLinearSolver(ctx->cvode_mem, ctx->LS, ctx->A);
    }

    if (ctx->solver_type == 3) {
        CVodeSetJacFn(
            ctx->cvode_mem,
            ctx->jac_fn ? cvode_step_jac_wrapper : cvode_step_sparse_fd_jac
        );
        ctx->jac_registered = 1;
    }

    if (n_events > 0 && ctx->event_fn) {
        CVodeRootInit(ctx->cvode_mem, n_events, cvode_step_root_wrapper);
    }

    return ctx;
}

int cvode_get_linear_solver_type(CvodeStepContext* ctx) {
    if (!ctx) return -1;
    return ctx->solver_type;
}

CvodeStepContext* cvode_init(
    int n_states,
    double t0,
    double* y0,
    int rhs_fn_ptr,
    int n_events,
    int event_fn_ptr,
    double rtol,
    double atol
) {
    return cvode_init_advanced(n_states, 0, 0, 0, 0, 0, t0, y0, rhs_fn_ptr, n_events, event_fn_ptr, rtol, atol);
}

int cvode_step(CvodeStepContext* ctx, double t_out, double* t_ret_ptr, double* y_ret) {
    sunrealtype t_ret;
    int flag = CVode(ctx->cvode_mem, (sunrealtype)t_out, ctx->y, &t_ret, CV_NORMAL);

    *t_ret_ptr = (double)t_ret;
    double* y_data = N_VGetArrayPointer(ctx->y);
    for (int i = 0; i < ctx->n_states; i++) {
        y_ret[i] = y_data[i];
    }

    return flag;
}

void cvode_reinit(CvodeStepContext* ctx, double t, double* y_new) {
    double* y_data = N_VGetArrayPointer(ctx->y);
    for (int i = 0; i < ctx->n_states; i++) {
        y_data[i] = y_new[i];
    }
    CVodeReInit(ctx->cvode_mem, (sunrealtype)t, ctx->y);
}

void cvode_free(CvodeStepContext* ctx) {
    if (!ctx) return;
    if (ctx->prev_colptrs) free(ctx->prev_colptrs);
    if (ctx->prev_rowvals) free(ctx->prev_rowvals);
    if (ctx->LS) SUNLinSolFree(ctx->LS);
    if (ctx->A) SUNMatDestroy(ctx->A);
    if (ctx->y) N_VDestroy(ctx->y);
    if (ctx->cvode_mem) CVodeFree(&ctx->cvode_mem);
    if (ctx->sunctx) SUNContext_Free(&ctx->sunctx);
    free(ctx);
}
