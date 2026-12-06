# @modelscript/ifc

**Maturity:** Alpha · **Extensions:** `.ifc`, `.ifcspf`

Industry Foundation Classes (IFC — ISO 16739 / ISO 10303-21 SPF) BIM & infrastructure language package (`.ifc`, `.ifcspf`) for ModelScript.

## Core Capabilities

- **Native WASM GLR Parser (`@modelscript/ifc/parser`)**: Parses ISO 10303-21 Header, Data, Anchor, Reference, and Signature sections (`IfcFile`) using `@modelscript/dsl` (`parser.tables.bin` + `modelscript-core.wasm`).
- **IFC4 & IFC4X3_ADD2 Schema & Indexer (`schema.ts`, `indexing.ts`)**: 180+ IFC4/IFC4X3 entity definitions with inheritance DAG, positional attributes, `Pset_*` / `Qto_*` catalogs, SI unit normalization (`IfcUnitAssignment`), spatial containment tree, opening voids/fills, space boundaries, and MEP port connections.
- **3D Geometry & 2D Floorplan Slicer (`@modelscript/cad`)**: Compiles `IfcLocalPlacement` transform chains, profile extrusions, revolutions, swept disks, B-Reps, face sets, `IfcMappedItem` instancing, and `IfcRelVoidsElement` boolean subtractions into 3D meshes (`compileIfcDocument`) and horizontal storey floorplans (`sliceAllDocumentFloorplans`).
- **LSP & 2D Diagrams (`lsp-providers.ts`, `diagram.ts`, `ui/IfcPanel.tsx`)**: Go-to-definition and find-references on `#id` handles, positional parameter hover, entity/enum/Pset completions, spatial/floorplan/MEP X6 diagrams, and React inspector panel.
- **Static Lints, buildingSMART IDS & 3D Clash Detection (`lints/`)**: `IFC1001`–`IFC5004` diagnostics, deterministic `.ids` XML specification validator (`validateIfcAgainstIds`), and BVH + narrow-phase triangle clash/clearance detector (`detectIfcClashes`).
- **Formal Building-Code Verification (`verification/`)**: Z3 / SMT-LIB 2 (`QF_LRA`) engine with analytical fallback verifying ADA egress, fire-compartment continuity, thermal envelope WWR/U-values, and headroom clearance (`verifyIfcBuildingCodes`).
- **Polyglot TGG Rules & Direct Thermal DAE Lowering (`tgg/`, `dae/`)**: 15 bidirectional TGG rules synchronizing IFC with EnergyPlus, Modelica, SysML v2, EPANET, OpenDSS, STEP, and OpenUSD, plus zero-wrapper RC thermal network lowering directly into `@modelscript/runtime`'s `DAEBuilder` (`lowerIfcToThermalDae`).
