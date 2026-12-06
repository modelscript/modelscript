# `@modelscript/citygml`

OGC CityGML 2.0/3.0 Heritage 3D/HBIM XML language package for ModelScript (`.gml`, `.citygml`), powered by `@modelscript/dsl` `xmlRules`.

## Features

- **Native WASM GLR XML Grammar (`src/language.ts`)**: Uses `xmlRules` from `@modelscript/dsl` with zero unresolved LR conflicts.
- **Static Linting (`src/lints.ts`)**:
  - `CGM1001` (`parse-error`): XML syntax errors.
  - `CGM1002` (`mismatched-tag`): Mismatched XML opening and closing tags.
  - `CGM3001` (`invalid-lod-tag`): Invalid or non-standard CityGML LoD representation tag (valid solid tags are `<lod1Solid>`..`<lod4Solid>`).
  - `CGM3002` (`negative-measured-height`): Negative or non-numeric `<measuredHeight>` value.
  - `CGM4001` (`unclosed-linear-ring`): Unclosed `<LinearRing>` where the first and last 3D vertices do not match.
  - `CGM4002` (`invalid-poslist-3d`): Non-3D `<posList>` coordinate sequence (`length % 3 !== 0` or fewer than `12` values).
- **CAD Bridge (`src/ast.ts`)**: `projectCityGmlToCadSummary` extracts building IDs, LoD levels, bounding boxes, polygon counts, and footprint/volume estimates.
- **LSP Services (`src/lsp.ts`)**: `validateCityGml`, `getCityGmlDocumentSymbols`, `getCityGmlHover`, and `getCityGmlCompletions`.
