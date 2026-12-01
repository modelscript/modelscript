---
title: "Spatial Canvas, 3D CAE & WebXR Rotunda"
description: "Polyglot Infinite Spatial Canvas (@modelscript/canvas), 3D CAD/CAE viewports (@modelscript/cad-viewer), and WebXR Engineering Rotunda (@modelscript/rotunda)."
---

# Spatial Canvas, 3D CAE & WebXR Rotunda

Beyond single-file text editors and 2D schematic panes, ModelScript provides three shared visualization and spatial collaboration packages consumed by `@modelscript/web` and `@modelscript/ide-client`:

---

## 1. Polyglot Infinite Spatial Canvas (`@modelscript/canvas`)

`packages/canvas/` powers `.mscanvas` boards—a zoomable, multiplayer spatial whiteboard where artifacts from all **{{metrics.languages}} documented formats** coexist on one infinite plane:

- **Canonical `.mscanvas` Schema & SSP 1.0 Export (`src/schema/`)**: Deterministic Git-friendly JSON document schema, referential validator, 6-artifact polyglot demo board (`Modelica` + `Simulink` + `KiCad` + `STEP` + `ReqIF` + `Monte Carlo UQ`), and SSP 1.0 XML export.
- **Infinite Spatial Engine (`src/core/`)**: Double-precision `CameraController`, $O(K_{\text{visible}})$ uniform-grid `CanvasSpatialIndex`, 4-tier semantic Level-of-Detail (`macro`, `thumbnail`, `interactive`, `focus`) with hysteresis, LRU `WebGlContextBudget` for 3D tiles, and transactional `CanvasCommandBus` undo/redo.
- **Tile Archetypes & Live FMI Wiring (`src/tiles/`, `src/threads/`)**: Maps formats across domain clusters onto 7 canonical tile archetypes (`schematic`, `ecad`, `cad3d`, `table`, `analytics`, `code`, `fmu`), with sub-tile anchor projection (3D-to-2D STEP pins, scroll-clamped ReqIF rows), FMI causality/unit validation, and causal Blast-Radius spotlighting.
- **Multiplayer CRDT State (`src/collab/`)**: Conflict-free LWW-Element-Map `CanvasCrdtStore` with Lamport clocks, delta convergence, peer cursors, and soft selection locks.
- **MCP Integration**: AI agents can create boards, drop artifacts, wire FMI ports, compute blast radius, and export SSP XML using `canvas_create_board`, `canvas_drop_artifact`, `canvas_wire_fmi`, `canvas_blast_radius`, and `canvas_export_ssp`.

---

## 2. 3D CAD, CAE & Zonotope Viewports (`@modelscript/cad-viewer`)

`packages/cad-viewer/` provides host-agnostic Three.js and React Three Fiber 3D rendering shared across `@modelscript/editor`, `@modelscript/ide-client`, and `@modelscript/web`:

- STEP/OpenSCAD B-Rep and mesh rendering with annotation parsing
- CAE simulation tree & local browser FEA/CFD runners with VTK field visualization
- Shared-scissor multi-viewport hosting and formal Zonotope / reachability-tube 3D overlays
- WebXR session utilities for stereo/spatial inspection

---

## 3. WebXR Engineering Rotunda (`@modelscript/rotunda`)

`packages/rotunda/` provides the 3D/WebXR Engineering Rotunda workspace:

- Spatial diagram stage with magnetic 3D port wiring
- Drafting podium, turntable showcase carousel, matrix stockroom, and wrist palette
- Curated component gallery catalog and multiplayer spatial presence
