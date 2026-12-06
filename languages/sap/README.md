# `@modelscript/sap`

ModelScript language package for **UC Berkeley SAP IV / SAP2000** structural finite-element analysis (FEA) models (`.s2k`, `.sap`, `.sap4`).

## Historical Context

**SAP** (_Structural Analysis Program_) originated at the **University of California, Berkeley** in the early 1970s under Edward L. Wilson, Klaus-Jürgen Bathe, and Fred E. Peterson (**SAP IV**, EERC Report 73-11, 1973). As one of the foundational linear static and dynamic finite-element codes in civil, structural, and earthquake engineering, SAP IV introduced modular 3D truss, beam/frame, plane, plate/shell, and solid element formulations alongside subspace iteration and Newmark-Beta / Wilson-Theta time-history integration.

The SAP lineage evolved through SAP80 and SAP90 into **SAP2000** (Computers and Structures, Inc.), whose plain-text `.s2k` interchange format preserves the tabular structural model organization (`TABLE: "..."` / `END TABLE DATA`, `JOINT COORDINATES`, `CONNECTIVITY - FRAME`, `MATERIAL PROPERTIES`, `LOAD PATTERNS`) alongside `$` comments and classic SAP IV control headers.

## Package Capabilities

- **Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` WASM GLR specification (`sapLanguage`) for `.s2k`, `.sap`, and `.sap4` structural input decks.
- **Cleanroom Parser (`src/parser/index.ts`)**: `parseSap()` extracts table blocks, key-value fields, joints, frame connectivity, elastic material properties, load patterns, nodal loads, classic SAP IV directives, and `$` comments with byte offsets and line/column spans.
- **Workspace Indexing (`src/indexing.ts`)**: `sapIndexing` indexes `.s2k`, `.sap`, `.sap4`, and content-sniffed SAP2000 table decks into `UnifiedWorkspace`.
- **Structural Lints (`src/lints/index.ts`)**: `lintSap()` validates duplicate joints/frames/materials/load patterns, undefined joint references in frame connectivity or nodal loads, degenerate zero-length frames, elastic modulus (`E1 > 0`), Poisson's ratio (`-1 < U12 < 0.5`), and missing `END TABLE DATA` terminators.
- **DAE Lowering (`src/dae/index.ts`)**: `lowerSapToDae()` lowers material stiffness `E`, joint count, frame element count, axial element stiffnesses, and a coupled structural dynamic equilibrium ODE system directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **LSP Services (`src/lsp.ts`)**: Diagnostics, document symbols, hover documentation, and completions (`validateSap`, `getSapDocumentSymbols`, `getSapHover`, `getSapCompletions`).
