---
name: manufacturing-3dp
description: Additive manufacturing (FDM/SLA/SLS) readiness workflow combining OpenSCAD modeling, multi-view PNG/SVG visual inspection, DFM wall/envelope/manifold checks, FEA sizing, and 3MF/STL export.
---

# 3D Printing & Additive Manufacturing Readiness Workflow

Use this workflow to design, visually inspect, structurally validate, and export watertight 3D-printable parts from OpenSCAD (`.scad`).

## 1. Design for Additive Manufacturing (DfAM) Rules

1. Orient primary load paths along XY print layers and avoid unsupported steep overhangs (> 45 deg) or trapped internal cavities without drain holes.
2. Expose print-critical clearances (`tolerance`, `wall_t`, `nozzle_d`) as top-level Customizer parameters so `cad_scad_patch_params` can adjust fitment without rewriting geometry.

## 2. Visual Multi-View Inspection

1. Call `cad_scad_render_views` with `format: "both"` (or `"png"`), `views: ["iso", "front", "top", "right"]`, and `showDimensions: true`.
2. Inspect the rendered PNG contact sheet to verify:
   - Flat base contact on the print bed (`Z = 0`)
   - Clearances around bolt holes, snap fits, and mating bosses
   - Absence of floating or disconnected islands

## 3. DFM & Structural Gate

1. Call `cad_scad_verify_dfm` with your printer's `maxEnvelopeMm` (e.g. `[256, 256, 256]`), `minWallThicknessMm` (e.g. `1.2` for 3 perimeters at 0.4 mm nozzle), and optional `maxVolumeMm3`.
2. Require `isWatertight === true` (0 boundary edges) and `isManifold === true` (0 non-manifold edges) before slicing.
3. For functional brackets, fixtures, or compliant mechanisms, run `cad_fea_closed_loop_size` to check peak von Mises stress and safety factor.

## 4. Slicer & Interchange Export

1. Export with `cad_scad_export`:
   - `format: "3mf"` (preferred for modern slicers with unit metadata)
   - `format: "stl"` (universal ASCII STL fallback)
   - `format: "step"` (CNC / injection-mold downstream CAD handoff)
