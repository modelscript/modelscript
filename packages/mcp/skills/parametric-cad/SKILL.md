---
name: parametric-cad
description: Structured 5-pass Text/Image-to-Parametric-CAD workflow using ModelScript OpenSCAD, multi-view orthographic SVG visual critique, CST parameter patching, DFM verification, and STEP/STL/3MF/USD export.
---

# Parametric CAD & Visual Critic Workflow

Use this 5-pass loop when generating or modifying parametric 3D mechanical parts from text prompts or reference images.

## Pass 1 — Requirements & Parameter Schema

1. Identify key functional dimensions (envelope `[X, Y, Z]` mm, mounting hole pitch/diameter, wall thickness, fillets/clearance).
2. Declare all tunable dimensions at the top of the `.scad` file with OpenSCAD Customizer bounds so `ScadParametricPanel` and `cad_scad_patch_params` can drive them cleanly:
   ```scad
   /* [Primary Envelope] */
   width = 60; // [20:1:200]
   depth = 40; // [20:1:200]
   wall_t = 3; // [1.5:0.5:10]
   ```

## Pass 2 — Blockout & Feature Tree Evaluation

1. Write clean, modular OpenSCAD using `difference()`, `union()`, `translate()`, `rotate()`, `cube()`, `cylinder()`, `linear_extrude()`.
2. Run `cad_scad_evaluate` to verify:
   - Zero error diagnostics
   - `hasGeometry === true`
   - Expected `parameters` and `featureTree` hierarchy

## Pass 3 — Multi-View Visual Critique

1. Call `cad_scad_render_views` with `views: ["iso", "front", "top", "right"]` and `showDimensions: true`.
2. Inspect the generated SVG contact sheet across all 4 projections:
   - Check symmetry, hole alignment, overhangs, and proportions against the user's prompt or reference image.
   - Verify AABB dimensions match design intent.
3. If geometry or proportions need adjustment, use `cad_scad_patch_params` for scalar dimension tweaks or refine the `.scad` features, then re-render with `cad_scad_render_views`.

## Pass 4 — Manufacturability (DFM) & Physics Gate

1. Call `cad_scad_verify_dfm` with target `maxEnvelopeMm`, `minWallThicknessMm`, and `maxVolumeMm3`.
2. Confirm `isManifold === true`, envelope fit passes, and zero critical lint errors remain.
3. For load-bearing parts, optionally run `cad_fea_closed_loop_size` to verify structural stress/safety factor.

## Pass 5 — Manufacturing & Digital-Thread Export

1. Export final validated geometry using `cad_scad_export`:
   - `step` (ISO 10303 B-rep/faceted CAD interchange)
   - `3mf` / `stl` (3D printing & slicing)
   - `usd` (OpenUSD robotics / visualization scenes)
