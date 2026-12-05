# SPDX-License-Identifier: AGPL-3.0-or-later
"""Optional direct ``wasmtime-py`` evaluator with deterministic fuel metering.

Supports:
  - ``spice-solver.wasm`` (``rlvr_eval_spice_batch``, zero host imports)
  - ``release.wasm`` (``rlvr_eval_dae_batch``, ``rlvr_eval_cad_clearance``,
    with a no-op ``env.abort`` host stub)
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

try:
    import wasmtime  # type: ignore[import-not-found]

    _HAS_WASMTIME = True
except ImportError:
    wasmtime = None  # type: ignore[assignment]
    _HAS_WASMTIME = False

# ─────────────────────────────────────────────────────────────────────────────
# Constants matching AssemblyScript WASM kernels
# ─────────────────────────────────────────────────────────────────────────────

SPICE_KIND_CODES: dict[str, int] = {
    "UNKNOWN": 0,
    "R": 1,
    "C": 2,
    "L": 3,
    "K": 4,
    "D": 5,
    "Q": 6,
    "M": 7,
    "V": 8,
    "I": 9,
    "E": 10,
    "F": 11,
    "G": 12,
    "H": 13,
}

SPICE_ANALYSIS_OP = 0
SPICE_ANALYSIS_AC = 1
SPICE_ANALYSIS_TRAN = 2

SPICE_METRIC_VALUE = 0
SPICE_METRIC_MIN = 1
SPICE_METRIC_MAX = 2
SPICE_METRIC_AVG = 3
SPICE_METRIC_AC_MAX_DB = 4
SPICE_METRIC_AC_MIN_DB = 5

SPICE_AC_DEC = 0
SPICE_AC_OCT = 1
SPICE_AC_LIN = 2

SPICE_NETLIST_HEADER_SIZE = 80
SPICE_CORNERS_HEADER_SIZE = 24
SPICE_SPEC_STRUCT = struct.Struct("<4i4d2i3d2i2d")  # 104 bytes
SPICE_VERDICT_STRUCT = struct.Struct("<2id")  # 16 bytes

RLVR_SUMMARY_STRIDE_F64 = 16
DAE_SUMMARY_STRUCT = struct.Struct("<16d")  # 128 bytes
DAE_SUMMARY_FIELDS = (
    "stl_rho0",
    "stl_min_rho",
    "stl_first_viol",
    "b2b_rmse",
    "b2b_nmse",
    "b2b_max_rel",
    "b2b_max_abs",
    "b2b_disc",
    "step_rise",
    "step_settle",
    "step_overshoot",
    "step_sse",
    "step_peak",
    "pass_ratio",
    "pass_ok",
    "num_steps_recorded",
)

CAD_MESH_META_STRUCT = struct.Struct("<6dI3i")  # 64 bytes
CAD_CONSTRAINT_STRUCT = struct.Struct("<2id")  # 16 bytes
CAD_PAIR_RESULT_STRUCT = struct.Struct("<4i2d")  # 32 bytes
CAD_SUMMARY_STRUCT = struct.Struct("<3d")  # 24 bytes


def is_wasmtime_available() -> bool:
    """Return ``True`` if ``wasmtime`` is importable in the current environment."""
    return _HAS_WASMTIME


def require_wasmtime() -> Any:
    """Return the ``wasmtime`` module or raise ``ImportError`` with install instructions."""
    if not _HAS_WASMTIME or wasmtime is None:
        raise ImportError(
            "`wasmtime` is required for WasmtimeFastEvaluator. "
            "Install it with: pip install 'modelscript-rlvr[wasm]' (or pip install wasmtime)."
        )
    return wasmtime


def align8(n: int) -> int:
    """Round ``n`` up to an 8-byte boundary."""
    return (n + 7) & ~7


# ─────────────────────────────────────────────────────────────────────────────
# Pure-Python C-ABI Memory Packing & Unpacking Helpers
# ─────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class SpiceNetlistBuffer:
    """Flattened SoA netlist specification ready for packing into WASM linear memory."""

    num_nodes: int
    num_branches: int
    kinds: Sequence[int]
    node_a: Sequence[int]
    node_b: Sequence[int]
    node_c: Sequence[int] = ()
    node_d: Sequence[int] = ()
    branch_idx: Sequence[int] = ()
    values: Sequence[float] = ()
    model_param_off: Sequence[int] = ()
    wave_off: Sequence[int] = ()
    model_params: Sequence[float] = ()
    wave_params: Sequence[float] = ()
    ic: Sequence[float] = ()
    has_ic: bool = False

    @property
    def num_comps(self) -> int:
        return len(self.kinds)

    @property
    def total_size(self) -> int:
        return self.num_nodes + self.num_branches


@dataclass(frozen=True)
class SpiceEvalSpec:
    """Evaluation specification matching ``specPtr`` (104 bytes) in ``spice_mna.ts``."""

    analysis_mode: int = SPICE_ANALYSIS_OP
    target_idx: int = 0
    metric_kind: int = SPICE_METRIC_VALUE
    op_max_iters: int = 100
    op_tol: float = 1e-6
    op_damping: float = 0.8
    ac_fstart: float = 10.0
    ac_fstop: float = 1e6
    ac_variation: int = SPICE_AC_DEC
    ac_points: int = 10
    tran_tstep: float = 1e-6
    tran_tstop: float = 1e-3
    tran_tstart: float = 0.0
    tran_uic: int = 0
    tran_method: int = 0
    min_bound: float = -math.inf
    max_bound: float = math.inf


@dataclass(frozen=True)
class CadMeshSpec:
    """CAD mesh AABB + optional triangle pointer matching ``meshesMetaPtr`` (64 bytes)."""

    aabb: tuple[float, float, float, float, float, float]
    triangles: Sequence[float] = ()
    part_id: int = 0
    flags: int = 0


@dataclass(frozen=True)
class CadClearanceConstraint:
    """Pairwise clearance constraint matching ``constraintsPtr`` (16 bytes)."""

    part_a: int
    part_b: int
    min_clearance: float


@dataclass(frozen=True)
class SpiceNetlistLayout:
    total_bytes: int
    kind_off: int
    na_off: int
    nb_off: int
    nc_off: int
    nd_off: int
    bidx_off: int
    val_off: int
    mpoff_off: int
    woff_off: int
    mparr_off: int
    warr_off: int
    icarr_off: int


def compute_spice_netlist_layout(netlist: SpiceNetlistBuffer) -> SpiceNetlistLayout:
    """Compute exact 8-byte-aligned byte offsets for ``NetlistHeader`` + SoA arrays."""
    num_comps = netlist.num_comps
    total_size = netlist.total_size
    off = SPICE_NETLIST_HEADER_SIZE

    kind_off = off
    off += align8(max(1, num_comps))
    na_off = off
    off += align8(max(1, num_comps) * 4)
    nb_off = off
    off += align8(max(1, num_comps) * 4)
    nc_off = off
    off += align8(max(1, num_comps) * 4)
    nd_off = off
    off += align8(max(1, num_comps) * 4)
    bidx_off = off
    off += align8(max(1, num_comps) * 4)
    val_off = off
    off += align8(max(1, num_comps) * 8)
    mpoff_off = off
    off += align8(max(1, num_comps) * 4)
    woff_off = off
    off += align8(max(1, num_comps) * 4)
    mparr_off = off
    off += align8(max(1, len(netlist.model_params)) * 8)
    warr_off = off
    off += align8(max(1, len(netlist.wave_params)) * 8)
    icarr_off = off
    off += align8(max(1, total_size) * 8)

    return SpiceNetlistLayout(
        total_bytes=off,
        kind_off=kind_off,
        na_off=na_off,
        nb_off=nb_off,
        nc_off=nc_off,
        nd_off=nd_off,
        bidx_off=bidx_off,
        val_off=val_off,
        mpoff_off=mpoff_off,
        woff_off=woff_off,
        mparr_off=mparr_off,
        warr_off=warr_off,
        icarr_off=icarr_off,
    )


def pack_spice_netlist(netlist: SpiceNetlistBuffer, base_ptr: int) -> bytes:
    """Pack a :class:`SpiceNetlistBuffer` into linear-memory bytes anchored at ``base_ptr``."""
    n = netlist.num_comps
    layout = compute_spice_netlist_layout(netlist)
    buf = bytearray(layout.total_bytes)

    struct.pack_into(
        "<4i12I4i",
        buf,
        0,
        n,
        netlist.num_nodes,
        netlist.num_branches,
        netlist.total_size,
        base_ptr + layout.kind_off,
        base_ptr + layout.na_off,
        base_ptr + layout.nb_off,
        base_ptr + layout.nc_off,
        base_ptr + layout.nd_off,
        base_ptr + layout.bidx_off,
        base_ptr + layout.val_off,
        base_ptr + layout.mpoff_off,
        base_ptr + layout.woff_off,
        base_ptr + layout.mparr_off,
        base_ptr + layout.warr_off,
        base_ptr + layout.icarr_off,
        1 if netlist.has_ic else 0,
        len(netlist.model_params),
        len(netlist.wave_params),
        0,
    )

    if n > 0:
        nc = list(netlist.node_c) if netlist.node_c else [-1] * n
        nd = list(netlist.node_d) if netlist.node_d else [-1] * n
        bidx = list(netlist.branch_idx) if netlist.branch_idx else [-1] * n
        vals = list(netlist.values) if netlist.values else [0.0] * n
        mpo = list(netlist.model_param_off) if netlist.model_param_off else [-1] * n
        wo = list(netlist.wave_off) if netlist.wave_off else [-1] * n

        struct.pack_into(f"<{n}B", buf, layout.kind_off, *netlist.kinds)
        struct.pack_into(f"<{n}i", buf, layout.na_off, *netlist.node_a)
        struct.pack_into(f"<{n}i", buf, layout.nb_off, *netlist.node_b)
        struct.pack_into(f"<{n}i", buf, layout.nc_off, *nc)
        struct.pack_into(f"<{n}i", buf, layout.nd_off, *nd)
        struct.pack_into(f"<{n}i", buf, layout.bidx_off, *bidx)
        struct.pack_into(f"<{n}d", buf, layout.val_off, *vals)
        struct.pack_into(f"<{n}i", buf, layout.mpoff_off, *mpo)
        struct.pack_into(f"<{n}i", buf, layout.woff_off, *wo)

    if netlist.model_params:
        struct.pack_into(
            f"<{len(netlist.model_params)}d",
            buf,
            layout.mparr_off,
            *netlist.model_params,
        )
    if netlist.wave_params:
        struct.pack_into(
            f"<{len(netlist.wave_params)}d",
            buf,
            layout.warr_off,
            *netlist.wave_params,
        )
    if netlist.has_ic and netlist.ic:
        struct.pack_into(
            f"<{len(netlist.ic)}d",
            buf,
            layout.icarr_off,
            *netlist.ic,
        )

    return bytes(buf)


def compute_spice_corners_total_bytes(num_corners: int, num_overrides: int) -> int:
    """Return total byte allocation needed for the SPICE corners header + arrays."""
    k = max(0, int(num_overrides))
    c = max(0, int(num_corners))
    comp_off = SPICE_CORNERS_HEADER_SIZE
    field_off = comp_off + align8(max(1, k) * 4)
    val_off = field_off + align8(max(1, k) * 4)
    return val_off + align8(max(1, c * k) * 8)


def pack_spice_corners(
    target_comp_idx: Sequence[int],
    target_field: Sequence[int],
    corner_values: Sequence[Sequence[float]],
    base_ptr: int,
) -> bytes:
    """Pack SPICE corner overrides table anchored at ``base_ptr``."""
    k = len(target_comp_idx)
    if len(target_field) != k:
        raise ValueError("target_comp_idx and target_field must have equal length.")
    num_corners = len(corner_values)
    for row in corner_values:
        if len(row) != k:
            raise ValueError(f"Each corner row must have length {k}, got {len(row)}.")

    comp_off = SPICE_CORNERS_HEADER_SIZE
    field_off = comp_off + align8(max(1, k) * 4)
    val_off = field_off + align8(max(1, k) * 4)
    total_bytes = val_off + align8(max(1, num_corners * k) * 8)
    buf = bytearray(total_bytes)

    struct.pack_into(
        "<2i3Ii",
        buf,
        0,
        k,
        0,
        base_ptr + comp_off,
        base_ptr + field_off,
        base_ptr + val_off,
        0,
    )
    if k > 0:
        struct.pack_into(f"<{k}i", buf, comp_off, *target_comp_idx)
        struct.pack_into(f"<{k}i", buf, field_off, *target_field)
        flat_vals: list[float] = []
        for row in corner_values:
            flat_vals.extend(float(v) for v in row)
        if flat_vals:
            struct.pack_into(f"<{len(flat_vals)}d", buf, val_off, *flat_vals)
    return bytes(buf)


def pack_spice_spec(spec: SpiceEvalSpec) -> bytes:
    """Pack a 104-byte ``SpiceEvalSpec`` struct."""
    return SPICE_SPEC_STRUCT.pack(
        int(spec.analysis_mode),
        int(spec.target_idx),
        int(spec.metric_kind),
        int(spec.op_max_iters),
        float(spec.op_tol),
        float(spec.op_damping),
        float(spec.ac_fstart),
        float(spec.ac_fstop),
        int(spec.ac_variation),
        int(spec.ac_points),
        float(spec.tran_tstep),
        float(spec.tran_tstop),
        float(spec.tran_tstart),
        int(spec.tran_uic),
        int(spec.tran_method),
        float(spec.min_bound),
        float(spec.max_bound),
    )


def unpack_spice_verdicts(raw: bytes | bytearray, num_corners: int) -> list[dict[str, Any]]:
    """Unpack ``num_corners`` 16-byte SPICE corner verdict records."""
    verdicts: list[dict[str, Any]] = []
    for i in range(num_corners):
        passed, converged, measured = SPICE_VERDICT_STRUCT.unpack_from(raw, i * 16)
        verdicts.append(
            {
                "passed": bool(passed),
                "converged": bool(converged),
                "measured_value": float(measured),
            }
        )
    return verdicts


def unpack_dae_summary_rows(raw: bytes | bytearray, num_corners: int) -> list[dict[str, float]]:
    """Unpack ``num_corners`` 16-f64 DAE summary rows emitted by ``rlvr_eval_dae_batch``."""
    rows: list[dict[str, float]] = []
    stride_bytes = RLVR_SUMMARY_STRIDE_F64 * 8
    for c in range(num_corners):
        vals = DAE_SUMMARY_STRUCT.unpack_from(raw, c * stride_bytes)
        rows.append(dict(zip(DAE_SUMMARY_FIELDS, (float(v) for v in vals))))
    return rows


def pack_cad_meshes_meta(
    meshes: Sequence[CadMeshSpec],
    tris_ptrs: Sequence[int] | None = None,
) -> bytes:
    """Pack ``numMeshes`` 64-byte CAD mesh metadata entries."""
    buf = bytearray(len(meshes) * CAD_MESH_META_STRUCT.size)
    for i, mesh in enumerate(meshes):
        t_ptr = tris_ptrs[i] if tris_ptrs is not None else 0
        num_tris = len(mesh.triangles) // 9 if t_ptr != 0 else 0
        CAD_MESH_META_STRUCT.pack_into(
            buf,
            i * CAD_MESH_META_STRUCT.size,
            *(float(x) for x in mesh.aabb),
            int(t_ptr),
            int(num_tris),
            int(mesh.part_id),
            int(mesh.flags),
        )
    return bytes(buf)


def pack_cad_constraints(constraints: Sequence[CadClearanceConstraint]) -> bytes:
    """Pack ``numConstraints`` 16-byte CAD clearance constraints."""
    buf = bytearray(len(constraints) * CAD_CONSTRAINT_STRUCT.size)
    for i, con in enumerate(constraints):
        CAD_CONSTRAINT_STRUCT.pack_into(
            buf,
            i * CAD_CONSTRAINT_STRUCT.size,
            int(con.part_a),
            int(con.part_b),
            float(con.min_clearance),
        )
    return bytes(buf)


def unpack_cad_pair_results(raw: bytes | bytearray, num_pairs: int) -> list[dict[str, Any]]:
    """Unpack ``num_pairs`` 32-byte CAD clearance pair result structs."""
    pairs: list[dict[str, Any]] = []
    for i in range(num_pairs):
        part_a, part_b, status, used_exact, dist, req = CAD_PAIR_RESULT_STRUCT.unpack_from(
            raw, i * CAD_PAIR_RESULT_STRUCT.size
        )
        pairs.append(
            {
                "part_a": int(part_a),
                "part_b": int(part_b),
                "status": int(status),
                "used_exact_mesh": bool(used_exact),
                "distance": float(dist),
                "required_clearance": float(req),
            }
        )
    return pairs


def unpack_cad_summary(raw: bytes | bytearray) -> dict[str, Any]:
    """Unpack 24-byte CAD summary (``violations``, ``gdt_feasible``, ``min_distance``)."""
    violations, gdt_feasible, min_distance = CAD_SUMMARY_STRUCT.unpack_from(raw, 0)
    return {
        "violations": int(violations),
        "gdt_feasible": bool(gdt_feasible != 0.0),
        "min_distance": float(min_distance),
    }


def _pack_f64_array(vals: Sequence[float]) -> bytes:
    if not vals:
        return b""
    return struct.pack(f"<{len(vals)}d", *(float(v) for v in vals))


def _pack_i32_array(vals: Sequence[int]) -> bytes:
    if not vals:
        return b""
    return struct.pack(f"<{len(vals)}i", *(int(v) for v in vals))


def _pack_u32_array(vals: Sequence[int]) -> bytes:
    if not vals:
        return b""
    return struct.pack(f"<{len(vals)}I", *(int(v) for v in vals))


# ─────────────────────────────────────────────────────────────────────────────
# WasmtimeFastEvaluator
# ─────────────────────────────────────────────────────────────────────────────


@dataclass
class _LoadedModule:
    store: Any
    instance: Any
    memory: Any
    exports: Any
    alloc_fn: Any
    free_fn: Any
    allocs: list[int] = field(default_factory=list)


class WasmtimeFastEvaluator:
    """Direct ``wasmtime-py`` evaluator for ModelScript WASM RLVR batch kernels.

    Provides deterministic instruction-fuel metering via ``store.set_fuel(fuel_budget)``
    for:
      - ``spice-solver.wasm`` (``rlvr_eval_spice_batch``, 0 host imports)
      - ``release.wasm`` (``rlvr_eval_dae_batch``, ``rlvr_eval_cad_clearance``,
        with a no-op ``env.abort`` stub)
    """

    def __init__(
        self,
        *,
        spice_wasm_path: str | Path | None = None,
        runtime_wasm_path: str | Path | None = None,
        fuel_budget: int = 50_000_000,
    ) -> None:
        wt = require_wasmtime()
        self._wt = wt
        self.fuel_budget = int(fuel_budget)
        if self.fuel_budget <= 0:
            raise ValueError("fuel_budget must be positive.")

        config = wt.Config()
        config.consume_fuel = True
        self._engine = wt.Engine(config)

        self._spice: _LoadedModule | None = None
        self._runtime: _LoadedModule | None = None

        if spice_wasm_path is not None:
            self.load_spice(spice_wasm_path)
        if runtime_wasm_path is not None:
            self.load_runtime(runtime_wasm_path)

    def _mem_write(self, mod: _LoadedModule, ptr: int, data: bytes) -> None:
        if data:
            mod.memory.write(mod.store, data, ptr)

    def _mem_read(self, mod: _LoadedModule, ptr: int, size: int) -> bytes:
        if size <= 0:
            return b""
        return bytes(mod.memory.read(mod.store, ptr, ptr + size))

    def _alloc(self, mod: _LoadedModule, size: int, tracked: list[int]) -> int:
        ptr = int(mod.alloc_fn(mod.store, max(1, int(size))))
        if ptr == 0:
            raise MemoryError(f"WASM allocator returned null pointer for {size} bytes.")
        tracked.append(ptr)
        return ptr

    def _free_all(self, mod: _LoadedModule, tracked: list[int]) -> None:
        if mod.free_fn is None:
            return
        for ptr in reversed(tracked):
            if ptr != 0:
                try:
                    mod.free_fn(mod.store, ptr)
                except Exception:
                    pass

    def _prepare_fuel(self, mod: _LoadedModule, fuel_budget: int | None) -> int:
        budget = self.fuel_budget if fuel_budget is None else int(fuel_budget)
        if budget <= 0:
            raise ValueError("fuel_budget must be positive.")
        mod.store.set_fuel(budget)
        return budget

    def load_spice(self, wasm_path: str | Path) -> None:
        """Load ``spice-solver.wasm`` with zero host imports."""
        wt = self._wt
        path = Path(wasm_path)
        module = wt.Module.from_file(self._engine, str(path))
        store = wt.Store(self._engine)
        store.set_fuel(self.fuel_budget)
        instance = wt.Instance(store, module, [])
        exports = instance.exports(store)
        self._spice = _LoadedModule(
            store=store,
            instance=instance,
            memory=exports["memory"],
            exports=exports,
            alloc_fn=exports["alloc"],
            free_fn=exports["free"],
        )

    def load_runtime(self, wasm_path: str | Path) -> None:
        """Load ``release.wasm`` providing a no-op ``env.abort`` host stub."""
        wt = self._wt
        path = Path(wasm_path)
        module = wt.Module.from_file(self._engine, str(path))
        store = wt.Store(self._engine)
        store.set_fuel(self.fuel_budget)

        linker = wt.Linker(self._engine)
        abort_ty = wt.FuncType(
            [wt.ValType.i32(), wt.ValType.i32(), wt.ValType.i32(), wt.ValType.i32()],
            [],
        )

        def _noop_abort(_msg: int, _file: int, _line: int, _col: int) -> None:
            return None

        linker.define(store, "env", "abort", wt.Func(store, abort_ty, _noop_abort))
        instance = linker.instantiate(store, module)
        exports = instance.exports(store)

        alloc_fn = exports["atomicChunkAlloc"] if "atomicChunkAlloc" in exports else exports["alloc"]
        free_fn = exports["atomicChunkFree"] if "atomicChunkFree" in exports else None

        self._runtime = _LoadedModule(
            store=store,
            instance=instance,
            memory=exports["memory"],
            exports=exports,
            alloc_fn=alloc_fn,
            free_fn=free_fn,
        )

    def eval_spice_batch(
        self,
        netlist: SpiceNetlistBuffer,
        target_comp_idx: Sequence[int],
        target_field: Sequence[int],
        corner_values: Sequence[Sequence[float]],
        spec: SpiceEvalSpec,
        *,
        fuel_budget: int | None = None,
    ) -> dict[str, Any]:
        """Run ``rlvr_eval_spice_batch`` across ``corner_values`` under fuel metering."""
        if self._spice is None:
            raise RuntimeError("SPICE WASM module is not loaded. Call load_spice() first.")
        mod = self._spice
        num_corners = len(corner_values)
        if num_corners <= 0:
            return {"pass_count": 0, "verdicts": [], "fuel_consumed": 0, "fuel_remaining": 0}

        budget = self._prepare_fuel(mod, fuel_budget)
        tracked: list[int] = []
        try:
            net_layout = compute_spice_netlist_layout(netlist)
            net_ptr = self._alloc(mod, net_layout.total_bytes, tracked)
            self._mem_write(mod, net_ptr, pack_spice_netlist(netlist, net_ptr))

            corners_bytes = compute_spice_corners_total_bytes(num_corners, len(target_comp_idx))
            corners_ptr = self._alloc(mod, corners_bytes, tracked)
            self._mem_write(
                mod,
                corners_ptr,
                pack_spice_corners(target_comp_idx, target_field, corner_values, corners_ptr),
            )

            spec_ptr = self._alloc(mod, SPICE_SPEC_STRUCT.size, tracked)
            self._mem_write(mod, spec_ptr, pack_spice_spec(spec))

            out_ptr = self._alloc(mod, num_corners * SPICE_VERDICT_STRUCT.size, tracked)

            fn = mod.exports["rlvr_eval_spice_batch"]
            pass_count = int(fn(mod.store, net_ptr, corners_ptr, num_corners, spec_ptr, out_ptr))
            raw_verdicts = self._mem_read(mod, out_ptr, num_corners * SPICE_VERDICT_STRUCT.size)
            remaining = int(mod.store.get_fuel())

            return {
                "pass_count": pass_count,
                "verdicts": unpack_spice_verdicts(raw_verdicts, num_corners),
                "fuel_consumed": budget - remaining,
                "fuel_remaining": remaining,
            }
        finally:
            self._free_all(mod, tracked)

    def eval_dae_batch(
        self,
        *,
        dae_ptr: int,
        bytecode: bytes,
        literals: Sequence[float],
        env_base: Sequence[float],
        corner_var_ids: Sequence[int],
        corners: Sequence[Sequence[float]],
        state_ids: Sequence[int],
        deriv_ids: Sequence[int],
        out_ids: Sequence[int],
        time_id: int = -1,
        start_time: float = 0.0,
        dt: float = 0.01,
        steps: int = 100,
        solver_kind: int = 0,
        atol: float = 1e-6,
        rtol: float = 1e-4,
        sys_table_ptr: int = 0,
        event_desc_ptr: int = 0,
        event_detector_ptr: int = 0,
        stl_ops: Sequence[int] = (),
        stl_consts: Sequence[float] = (),
        ref_time: Sequence[float] = (),
        ref_traj: Sequence[float] = (),
        ref_steps: int = 0,
        ref_outs: int = 0,
        b2b_abs_tol: float = 1e-4,
        b2b_rel_tol: float = 1e-3,
        step_sig_idx: int = -1,
        has_target: int = 0,
        target_val: float = 0.0,
        settling_band: float = 0.02,
        energy_sig_idx: int = -2,
        max_energy_growth_ratio: float = 1.05,
        fuel_budget: int | None = None,
    ) -> dict[str, Any]:
        """Run ``rlvr_eval_dae_batch`` in ``release.wasm`` under fuel metering."""
        if self._runtime is None:
            raise RuntimeError("Runtime WASM module is not loaded. Call load_runtime() first.")
        mod = self._runtime
        num_corners = len(corners)
        num_corner_params = len(corner_var_ids)
        if num_corners <= 0:
            return {"worst_score": 0.0, "rows": [], "fuel_consumed": 0, "fuel_remaining": 0}

        budget = self._prepare_fuel(mod, fuel_budget)
        tracked: list[int] = []
        try:
            bc_ptr = self._alloc(mod, len(bytecode), tracked)
            self._mem_write(mod, bc_ptr, bytecode)

            lit_ptr = 0
            if literals:
                lit_ptr = self._alloc(mod, len(literals) * 8, tracked)
                self._mem_write(mod, lit_ptr, _pack_f64_array(literals))

            env_ptr = self._alloc(mod, len(env_base) * 8, tracked)
            self._mem_write(mod, env_ptr, _pack_f64_array(env_base))

            cvar_ptr = 0
            if corner_var_ids:
                cvar_ptr = self._alloc(mod, len(corner_var_ids) * 4, tracked)
                self._mem_write(mod, cvar_ptr, _pack_i32_array(corner_var_ids))

            flat_corners: list[float] = []
            for row in corners:
                if len(row) != num_corner_params:
                    raise ValueError(
                        f"Each DAE corner row must match corner_var_ids length {num_corner_params}."
                    )
                flat_corners.extend(float(v) for v in row)
            corners_ptr = 0
            if flat_corners:
                corners_ptr = self._alloc(mod, len(flat_corners) * 8, tracked)
                self._mem_write(mod, corners_ptr, _pack_f64_array(flat_corners))

            sids_ptr = 0
            if state_ids:
                sids_ptr = self._alloc(mod, len(state_ids) * 4, tracked)
                self._mem_write(mod, sids_ptr, _pack_i32_array(state_ids))

            dids_ptr = 0
            if deriv_ids:
                dids_ptr = self._alloc(mod, len(deriv_ids) * 4, tracked)
                self._mem_write(mod, dids_ptr, _pack_i32_array(deriv_ids))

            oids_ptr = 0
            if out_ids:
                oids_ptr = self._alloc(mod, len(out_ids) * 4, tracked)
                self._mem_write(mod, oids_ptr, _pack_i32_array(out_ids))

            stl_ops_ptr = 0
            if stl_ops:
                stl_ops_ptr = self._alloc(mod, len(stl_ops) * 4, tracked)
                self._mem_write(mod, stl_ops_ptr, _pack_i32_array(stl_ops))

            stl_consts_ptr = 0
            if stl_consts:
                stl_consts_ptr = self._alloc(mod, len(stl_consts) * 8, tracked)
                self._mem_write(mod, stl_consts_ptr, _pack_f64_array(stl_consts))

            ref_time_ptr = 0
            if ref_time:
                ref_time_ptr = self._alloc(mod, len(ref_time) * 8, tracked)
                self._mem_write(mod, ref_time_ptr, _pack_f64_array(ref_time))

            ref_traj_ptr = 0
            if ref_traj:
                ref_traj_ptr = self._alloc(mod, len(ref_traj) * 8, tracked)
                self._mem_write(mod, ref_traj_ptr, _pack_f64_array(ref_traj))

            out_bytes = num_corners * DAE_SUMMARY_STRUCT.size
            out_ptr = self._alloc(mod, out_bytes, tracked)

            fn = mod.exports["rlvr_eval_dae_batch"]
            worst_score = float(
                fn(
                    mod.store,
                    int(dae_ptr),
                    bc_ptr,
                    len(bytecode),
                    lit_ptr,
                    env_ptr,
                    len(env_base),
                    cvar_ptr,
                    corners_ptr,
                    num_corners,
                    num_corner_params,
                    sids_ptr,
                    dids_ptr,
                    len(state_ids),
                    oids_ptr,
                    len(out_ids),
                    int(time_id),
                    float(start_time),
                    float(dt),
                    int(steps),
                    int(solver_kind),
                    float(atol),
                    float(rtol),
                    int(sys_table_ptr),
                    int(event_desc_ptr),
                    int(event_detector_ptr),
                    stl_ops_ptr,
                    len(stl_ops),
                    stl_consts_ptr,
                    ref_time_ptr,
                    ref_traj_ptr,
                    int(ref_steps),
                    int(ref_outs),
                    float(b2b_abs_tol),
                    float(b2b_rel_tol),
                    int(step_sig_idx),
                    int(has_target),
                    float(target_val),
                    float(settling_band),
                    int(energy_sig_idx),
                    float(max_energy_growth_ratio),
                    out_ptr,
                )
            )
            raw_rows = self._mem_read(mod, out_ptr, out_bytes)
            remaining = int(mod.store.get_fuel())

            return {
                "worst_score": worst_score,
                "rows": unpack_dae_summary_rows(raw_rows, num_corners),
                "fuel_consumed": budget - remaining,
                "fuel_remaining": remaining,
            }
        finally:
            self._free_all(mod, tracked)

    def eval_cad_clearance(
        self,
        meshes: Sequence[CadMeshSpec],
        constraints: Sequence[CadClearanceConstraint] = (),
        *,
        cz_ptr: int = 0,
        fuel_budget: int | None = None,
    ) -> dict[str, Any]:
        """Run ``rlvr_eval_cad_clearance`` in ``release.wasm`` under fuel metering."""
        if self._runtime is None:
            raise RuntimeError("Runtime WASM module is not loaded. Call load_runtime() first.")
        mod = self._runtime
        num_meshes = len(meshes)
        num_pairs = (num_meshes * (num_meshes - 1)) // 2 if num_meshes >= 2 else 0

        budget = self._prepare_fuel(mod, fuel_budget)
        tracked: list[int] = []
        try:
            tris_ptrs: list[int] = []
            for mesh in meshes:
                if mesh.triangles:
                    t_ptr = self._alloc(mod, len(mesh.triangles) * 8, tracked)
                    self._mem_write(mod, t_ptr, _pack_f64_array(mesh.triangles))
                    tris_ptrs.append(t_ptr)
                else:
                    tris_ptrs.append(0)

            meta_ptr = 0
            if num_meshes > 0:
                meta_bytes = pack_cad_meshes_meta(meshes, tris_ptrs)
                meta_ptr = self._alloc(mod, len(meta_bytes), tracked)
                self._mem_write(mod, meta_ptr, meta_bytes)

            con_ptr = 0
            if constraints:
                con_bytes = pack_cad_constraints(constraints)
                con_ptr = self._alloc(mod, len(con_bytes), tracked)
                self._mem_write(mod, con_ptr, con_bytes)

            pair_ptr = 0
            pair_bytes = num_pairs * CAD_PAIR_RESULT_STRUCT.size
            if num_pairs > 0:
                pair_ptr = self._alloc(mod, pair_bytes, tracked)

            summary_ptr = self._alloc(mod, CAD_SUMMARY_STRUCT.size, tracked)

            fn = mod.exports["rlvr_eval_cad_clearance"]
            compliant = int(
                fn(
                    mod.store,
                    meta_ptr,
                    num_meshes,
                    con_ptr,
                    len(constraints),
                    pair_ptr,
                    int(cz_ptr),
                    summary_ptr,
                )
            )
            raw_summary = self._mem_read(mod, summary_ptr, CAD_SUMMARY_STRUCT.size)
            summary = unpack_cad_summary(raw_summary)
            pairs = (
                unpack_cad_pair_results(self._mem_read(mod, pair_ptr, pair_bytes), num_pairs)
                if num_pairs > 0
                else []
            )
            remaining = int(mod.store.get_fuel())

            return {
                "compliant": bool(compliant == 1),
                **summary,
                "pairs": pairs,
                "fuel_consumed": budget - remaining,
                "fuel_remaining": remaining,
            }
        finally:
            self._free_all(mod, tracked)
