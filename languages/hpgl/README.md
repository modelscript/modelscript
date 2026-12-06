# @modelscript/hpgl

**HP-GL / HP-GL/2** (Hewlett-Packard Graphics Language, 1977) language support for ModelScript.

## Historical & Technical Overview

Introduced in 1977 with the Hewlett-Packard 9872A flatbed pen plotter, **HP-GL** (and its 1990 successor **HP-GL/2**) became the de facto vector command standard for electromechanical pen plotters, vinyl cutters, CAD hardcopy devices, and precision laser plotters.

HP-GL programs are streams of two-letter ASCII mnemonics followed by comma- or space-separated numeric arguments (in standard plotter units of `1016` units/inch, or `40` units/mm) and terminated by `;`:

- **Initialization & Media:** `IN` (Initialize), `DF` (Default), `PG` (Page Advance)
- **Pen Selection & Speed:** `SP` (Select Pen), `VS` (Velocity Select), `PW` (Pen Width)
- **Motion & Coordinates:** `PU` (Pen Up), `PD` (Pen Down), `PA` (Plot Absolute), `PR` (Plot Relative)
- **Geometric Primitives:** `CI` (Circle), `AA` (Arc Absolute), `AR` (Arc Relative), `EA`/`ER`/`RA`/`RR` (Rectangles)
- **Scaling & Windowing:** `IP` (Input P1 and P2), `SC` (Scale), `IW` (Input Window), `RO` (Rotate Coordinate System)
- **Annotation:** `LB` (Label Text), `SI`/`SR` (Character Size), `DI`/`DR` (Label Direction), `CO` (Comment)

## Package Architecture

- **`src/language.ts`**: Declarative `@modelscript/dsl` WASM GLR grammar (`hpglLanguage`) supporting `.hpgl`, `.plt`, and `.hpg`.
- **`src/parser/index.ts`**: Cleanroom HP-GL / HP-GL/2 parser (`parseHpgl`) computing exact spans, segments, pen travel distances, and coordinate extents.
- **`src/lints/index.ts`**: Static diagnostics (`HPGL1001`–`HPGL4003`) for syntax errors, unknown commands, odd `(x, y)` coordinate lists, invalid arity/ranges, unparked pens, and missing `IN`.
- **`src/dae/index.ts`**: Direct lowering (`lowerHpglToDae`) of pen travel kinematics, command counts, and coordinate bounding extents into `@modelscript/runtime`'s `DAEBuilder`.
- **`src/indexing.ts` & `src/lsp.ts`**: `UnifiedWorkspace` indexing with content sniffing and full LSP validation, document symbols, hover docs, and completions.
