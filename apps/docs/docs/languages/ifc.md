---
title: "IFC (ISO 16739 / ISO 10303-21)"
description: "@modelscript/ifc provides a WASM GLR parser, IFC4/4X3 schema & spatial/Pset indexer, 3D geometry & 2D floorplan slicer, IDS & clash lints, Z3 building-code verification, 15 polyglot TGG rules, and direct thermal DAE lowering."
---

# IFC (ISO 16739 / ISO 10303-21)

`@modelscript/ifc` (`languages/ifc`) provides a native WebAssembly GLR parser, IFC2X3 / IFC4 / IFC4X3 schema registry and spatial/property indexer, 3D solid & 2D floorplan geometry pipeline, buildingSMART IDS XML & 3D BVH clash lints (`IFC1001`–`IFC5004`), Z3 SMT formal building-code verification, 15 CPA-verified bidirectional Triple Graph Grammar (TGG) rules, and zero-allocation thermal `DAEBuilder` lowering for Industry Foundation Classes (`.ifc`, `.ifcspf`).

---

## Supported Extensions & Standards

| Extension         | Standard                                 | Scope                                                                                                               |
| :---------------- | :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `.ifc`, `.ifcspf` | ISO 16739-1 (`IFC2X3`, `IFC4`, `IFC4X3`) | ISO 10303-21 Ed. 2 & Ed. 3 STEP Physical File (SPF) BIM geometry, spatial trees, `Pset_*`/`Qto_*`, and MEP networks |

---

## Capabilities

### 1. Native WASM GLR Parser (`@modelscript/ifc/parser`)

- Parses ISO 10303-21 Ed. 2 and Ed. 3 SPF files including `HEADER;`, `ANCHOR;`, `REFERENCE;`, `DATA;`, `SIGNATURE;`, and `END-ISO-10303-21;` sections into linear-memory CST nodes (`IfcFile`, `HeaderSection`, `DataSection`, `EntityInstance`, `SimpleRecord`, `ComplexRecord`).
- Decodes SPF string escapes (`''`, `\X2\...\X0\` UTF-16BE, `\X4\...\X0\` UTF-32BE, `\X\HH`, `\S\c`, `\\`) and validates 22-character compressed Base64 `GlobalId` identifiers (`validateIfcGuid`) in a single linear pass with zero regex backtracking.

### 2. Schema Registry & BIM Indexer (`indexIfcDocument`)

- **Schema Registry (`languages/ifc/src/schema.ts`)**: Covers core IFC2X3, IFC4, and IFC4X3 entities (spatial structure, building elements, MEP distribution, civil/infrastructure facilities, geometry, and relationship types) with subtype inheritance checks (`isSubtypeOf`).
- **Spatial & Property Index (`IfcDocumentIndex`)**:
  - Builds the full `spatialTree` (`IfcProject` → `IfcSite` → `IfcBuilding` → `IfcBuildingStorey` → `IfcSpace`) and maps elements via `containedInStoreyByElementId`.
  - Extracts `Pset_*` property sets (`propertySetsByElementId`), `Qto_*` base quantities (`quantitiesByElementId`), materials (`materialsByElementId`), classifications (`classificationsByElementId`), `IfcRelVoidsElement` / `IfcRelFillsElement` void–fill links, `IfcRelSpaceBoundary` thermal/spatial links, and MEP `IfcRelConnectsPorts` topology.
  - Resolves `IfcUnitAssignment` (`IFCSIUNIT`, `IFCCONVERSIONBASEDUNIT`, `IFCMEASUREWITHUNIT`) to SI scale factors (`lengthToMeter`, `areaToSqMeter`, `volumeToCubicMeter`, `angleToRadian`).

### 3. 3D Geometry Compilation & 2D Floorplan Slicer

- **`compileIfcDocument` (`@modelscript/cad/ifc-compiler`)**: Compiles `IfcExtrudedAreaSolid`, `IfcRevolvedAreaSolid`, `IfcFacetedBrep`, `IfcTriangulatedFaceSet`, `IfcBooleanClippingResult`, `IfcMappedItem`, and `IfcLocalPlacement` chains into world-space 3D triangle meshes (`IfcSerializedMesh[]`), applying CSG `IfcRelVoidsElement` opening subtractions when `applyVoids: true`.
- **`sliceDocumentFloorplan` / `sliceAllDocumentFloorplans` (`@modelscript/cad/ifc-floorplan`)**: Slices 3D building meshes at each `IFCBUILDINGSTOREY` horizontal cut plane ($z = \text{elevation} + 1.2\,\text{m}$) to emit 2D architectural segments (`IfcFloorplanSegment`) and `IFCSPACE` room polygons with computed areas and centroids (`IfcFloorplanSpace`).

### 4. Lints (`IFC1001`–`IFC5004`), buildingSMART IDS & 3D Clash Detection

- **SPF & BIM Semantic Linter (`lintIfcContent`, `lintIfcIndex`)**: Checks SPF framing, schema declarations, dangling `#id` references, duplicate entity IDs / `GlobalId`s, cyclic spatial/aggregation hierarchies, attribute arity, enumeration literals, unit assignments, orphaned elements, missing space boundaries, EXPRESS `WHERE` rules, and fire/thermal properties (`IFC1001`–`IFC5004`).
- **buildingSMART IDS Validation (`parseIdsXml`, `validateIfcAgainstIds`)**: Evaluates XML Information Delivery Specification facets (`entity`, `attribute`, `property`, `material`, `classification`, `partOf`) with `required` / `optional` / `prohibited` cardinalities and XSD value constraints, emitting `IFC5001` diagnostics.
- **3D BVH Clash & Clearance Detection (`detectIfcClashes`)**: Uses `@modelscript/cad`'s `AssemblyBVH` broad-phase and triangle-level narrow-phase intersection to flag hard geometric penetrations (`IFC5002`) and soft clearance violations (`IFC5003`) while automatically skipping host–opening–fill and port-connected MEP pairs.

### 5. Formal Building-Code Verification (`Z3` / `QF_LRA` SMT)

`verifyIfcBuildingCodes` and `verifyIfcBuildingCodesSync` (`languages/ifc/src/verification/`) extract building facts (`extractCodeFactsFromIndex`) and emit `QF_LRA` SMT-LIB 2 negation queries (`emitSmtLibForRulePack`) across four code packs, executing **Z3** when available or a deterministic analytical linear solver fallback:

| Rule Pack   | Witness ID               | Verified Constraints                                                                                                    |
| :---------- | :----------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| `egress`    | `IFC-CODE-EGRESS-001`    | ADA minimum door clear width ($\ge 0.813\,\text{m}$), corridor width ($\ge 1.118\,\text{m}$), and space egress coverage |
| `fire`      | `IFC-CODE-FIRE-001`      | Fire-compartment boundary ratings (`FireRating` hours $\ge$ required assembly rating)                                   |
| `envelope`  | `IFC-CODE-ENVELOPE-001`  | Exterior wall & window thermal transmittance (`ThermalTransmittance` $U$-value bounds)                                  |
| `clearance` | `IFC-CODE-CLEARANCE-001` | Minimum clear headroom height ($\ge 2.134\,\text{m}$) for spaces, doors, and slabs                                      |

### 6. Direct Linear-Memory Thermal `DAEBuilder` Lowering

`lowerIfcToThermalDae` (`languages/ifc/src/dae/thermal-lowerer.ts`) lowers `IFCSPACE` zones, `IFCRELSPACEBOUNDARY` links, `Pset_WallCommon` / `Pset_WindowCommon` $U$-values, and `Qto_SpaceBaseQuantities` directly into `@modelscript/runtime`'s `DAEBuilder` struct-of-arrays arena with zero intermediate AST wrapper allocations:

$$C_i \frac{d T_i}{dt} = \sum_{j \in \mathcal{N}(i)} U_{ij} A_{ij} \left(T_j - T_i\right) + Q_{\text{int},i}$$

| Symbol             | Meaning                                                   | Units                                                        |
| :----------------- | :-------------------------------------------------------- | :----------------------------------------------------------- |
| $C_i$              | Zone thermal air capacitance ($V_i \cdot c_{\text{air}}$) | $\text{J}\cdot\text{K}^{-1}$                                 |
| $T_i, T_j$         | Zone / adjacent zone or outdoor air temperature           | $\text{K}$                                                   |
| $U_{ij}, A_{ij}$   | Boundary thermal transmittance and surface area           | $\text{W}\cdot\text{m}^{-2}\cdot\text{K}^{-1}$, $\text{m}^2$ |
| $Q_{\text{int},i}$ | Internal occupancy, lighting, and equipment gain          | $\text{W}$                                                   |

---

## Polyglot TGG Rules (15 Bidirectional Rules)

`@modelscript/ifc` registers 15 CPA-verified bidirectional Triple Graph Grammar (TGG) rules (`ifcTggRules` / `ifcPolyglotConfig` in `languages/ifc/src/tgg/ifc-rules.ts`) synchronizing IFC4 across **7 engineering domains**:

| Rule Name                               | Source (`ifc`)          | Target Language | Target Construct                                           |
| :-------------------------------------- | :---------------------- | :-------------- | :--------------------------------------------------------- |
| `IfcSpaceToEnergyPlusZone`              | `IfcSpace`              | `energyplus`    | `ThermalZone`                                              |
| `IfcWallBoundaryToEnergyPlusSurface`    | `IfcRelSpaceBoundary`   | `energyplus`    | `BuildingSurface`                                          |
| `IfcWindowToEnergyPlusFenestration`     | `IfcWindow`             | `energyplus`    | `FenestrationSurface`                                      |
| `IfcSpaceToModelicaThermalZone`         | `IfcSpace`              | `modelica`      | `ComponentClause` (`Buildings.ThermalZones...ThermalZone`) |
| `IfcDuctToModelicaFluidPipe`            | `IfcDuctSegment`        | `modelica`      | `ComponentClause` (`Modelica.Fluid.Pipes.DynamicPipe`)     |
| `IfcBuildingToModelicaModel`            | `IfcBuilding`           | `modelica`      | `ClassDefinition` (`model`)                                |
| `IfcBuildingElementToSysmlPartDef`      | `IfcBuildingElement`    | `sysml2`        | `PartDefinition`                                           |
| `IfcSpaceToSysmlPartUsage`              | `IfcSpace`              | `sysml2`        | `PartUsage` (`ThermalSpace`)                               |
| `IfcDistributionSystemToSysmlSubsystem` | `IfcDistributionSystem` | `sysml2`        | `PartUsage` (`DistributionSubsystem`)                      |
| `IfcIdsRequirementToSysmlRequirement`   | `IfcIdsRequirement`     | `sysml2`        | `RequirementUsage`                                         |
| `IfcPipeSegmentToEpanetPipe`            | `IfcPipeSegment`        | `epanet`        | `EpanetPipe`                                               |
| `IfcDistributionPortToEpanetNode`       | `IfcDistributionPort`   | `epanet`        | `EpanetJunction`                                           |
| `IfcCableSegmentToOpenDssLine`          | `IfcCableSegment`       | `opendss`       | `LineElement`                                              |
| `IfcProductToStepProduct`               | `IfcProduct`            | `step`          | `StepEntity` (`PRODUCT`)                                   |
| `IfcElementToUsdPrim`                   | `IfcElement`            | `usd`           | `UsdPrim`                                                  |

---

## IDE Actions & MCP Tools

`ifcLanguage.actions` (`languages/ifc/src/language.ts`) exposes built-in workflows and language-model tools for AI agents and MCP integration:

| Action ID               | Tool Name                   | Description                                                                        |
| :---------------------- | :-------------------------- | :--------------------------------------------------------------------------------- |
| `open_ifc_viewer`       | `ifc_open_bim_viewer`       | Compiles IFC building geometry into 3D meshes and 2D storey floorplan slices       |
| `verify_building_codes` | `ifc_verify_building_codes` | Runs formal Z3/SMT verification of egress, fire, envelope, and clearance rules     |
| `detect_clashes`        | `ifc_detect_clashes`        | Runs BVH broad-phase + narrow-phase triangle intersection for clashes & clearances |

---

## CLI Usage

```bash
# Inspect IFC spatial hierarchy, storeys, Pset_* / Qto_* sets, and MEP ports
npx msx ifc inspect Building.ifc

# Validate IFC4/4X3 schema rules and optional buildingSMART IDS XML requirements
npx msx ifc lint Building.ifc --ids Requirements.ids

# Run formal Z3 building-code verification (egress, fire, envelope, clearance)
npx msx ifc verify Building.ifc

# Detect 3D geometric hard clashes and soft clearance violations
npx msx ifc clash Building.ifc --min-clearance 0.05

# Slice 2D SVG storey floorplans or lower thermal zones to Modelica / DAEBuilder
npx msx ifc floorplan Building.ifc --out floorplan.svg
npx msx ifc dae Building.ifc
```

---

## Diagnostic Rules

<LintRules lang="ifc" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="ifc" />
