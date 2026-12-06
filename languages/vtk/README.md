# `@modelscript/vtk` — Legacy ASCII VTK (1993, Kitware)

ModelScript language package for the **Legacy ASCII VTK DataFile** format (Visualization Toolkit, originated 1993 at GE Corporate R&D / Kitware).

## Overview

Legacy ASCII `.vtk` files encode scientific visualization meshes and field attributes in a five-part plain-text structure:

1. **Header** — `# vtk DataFile Version x.y` (e.g., `2.0`, `3.0`, `4.2`).
2. **Title** — Free-form dataset title line (up to 256 characters).
3. **Format** — `ASCII` (or `BINARY`).
4. **Dataset Topology & Geometry (`DATASET`)** — Supports `STRUCTURED_POINTS`, `STRUCTURED_GRID`, `RECTILINEAR_GRID`, `POLYDATA`, and `UNSTRUCTURED_GRID` with `DIMENSIONS`, `ORIGIN`, `SPACING`, `POINTS`, `VERTICES`, `LINES`, `POLYGONS`, `TRIANGLE_STRIPS`, `CELLS`, and `CELL_TYPES`.
5. **Dataset Attributes** — `POINT_DATA` and `CELL_DATA` sections containing `SCALARS`, `VECTORS`, `NORMALS`, and `LOOKUP_TABLE` definitions.

## Capabilities

- **Declarative Grammar (`./language`)**: `@modelscript/dsl` WASM GLR grammar specification (`vtkLanguage`) for `.vtk` syntax tokenization and CST construction.
- **Cleanroom Parser (`./parser`)**: `parseVtk(text, uri)` extracts geometry, topology, field values, and source spans with diagnostic recovery.
- **Workspace Indexing (`./indexing`)**: `vtkIndexing` indexes `.vtk` files and `# vtk DataFile Version` content into `UnifiedWorkspace`.
- **Static Linting (`./lints`)**: `lintVtk` validates header structure, dataset declarations, duplicate field names, point/cell/attribute counts, cell vertex index bounds, and lookup tables (`VTK1001`–`VTK4002`).
- **DAE Lowering (`./dae`)**: `lowerVtkToDae` lowers mesh dimensions, point/cell counts, bounding boxes, and scalar field summary statistics into `@modelscript/runtime`'s `DAEBuilder`.
- **LSP Services (`./lsp`)**: `validateVtk`, `getVtkDocumentSymbols`, `getVtkHover`, and `getVtkCompletions`.
