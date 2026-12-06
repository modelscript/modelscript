# Polyglot Bioprocess Digital Twin

End-to-end reference workspace demonstrating how ModelScript unifies **systems biology (SBML Level 3 + FBC)**, **continuous-time bioreactor dynamics (Modelica)**, **process plant P&ID topology (DEXPI / Proteus XML)**, **batch automation (ISA-88 / BatchML)**, **COMBINE archive packaging (`.omex`)**, **BFO/IOF/ChEBI/SBO/OntoCAPE semantic auditing (OWL 2 + SHACL)**, and **headless SVG schematic/pathway rendering** (`@modelscript/diagram`).

---

## Linked Domain Artifacts

| File                                                           | Standard / Domain            | Role in the Bioprocess Digital Thread                                                                                                                                                                                                                                 |
| :------------------------------------------------------------- | :--------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`metabolism.sbml`](./metabolism.sbml)                         | SBML Level 3 v1 + FBC v2     | Central carbon metabolism (glycolysis, ethanolic fermentation, oxidative phosphorylation, ATP maintenance, and biomass assembly) with chemical formulas, ionic charges, and flux bounds.                                                                              |
| [`bioreactor.mo`](./bioreactor.mo)                             | Modelica (`.mo`)             | Continuous-time fed-batch stirred-tank bioreactor (`FedBatchBioreactor`) tracking working volume `V`, biomass `X`, glucose `S`, product `P`, dissolved oxygen `DO`, broth temperature `T`, exponential feed `F`, and PI cooling jacket control (`TIC-201` / `E-201`). |
| [`plant.dexpi.xml`](./plant.dexpi.xml)                         | DEXPI / Proteus XML 4.0.1    | Process plant P&ID defining Seed Fermenter `V-101`, Production Bioreactor `R-201`, Jacket Heat Exchanger `E-201`, Harvest Pump `P-201`, piping network segments (`SYS-BIO-200`), and instrumentation loops (`TIC-201`, `AIC-201`).                                    |
| [`recipe.batchml.xml`](./recipe.batchml.xml)                   | ISA-88 / B2MML BatchML       | Master Recipe (`REC-BIOPROCESS-DT-001`) orchestrating `Sterilize` $\rightarrow$ `Inoculate` $\rightarrow$ `Fed-Batch Growth` $\rightarrow$ `Harvest` with `EquipmentRequirement` bindings to `V-101`, `R-201`, `E-201`, and `P-201`.                                  |
| [`manifest.xml`](./manifest.xml)                               | COMBINE OMEX Manifest        | Standard COMBINE archive manifest indexing `metabolism.sbml` (`master="true"`), `bioreactor.mo`, `plant.dexpi.xml`, and `recipe.batchml.xml`.                                                                                                                         |
| [`verify-digital-twin.test.ts`](./verify-digital-twin.test.ts) | `node:test` E2E Verification | End-to-end verification suite linking `@modelscript/exchange`, `@modelscript/simulate`, `@modelscript/ontology`, and `@modelscript/diagram`.                                                                                                                          |

---

## End-to-End Verification Pipeline

The [`verify-digital-twin.test.ts`](./verify-digital-twin.test.ts) test suite exercises every stage of the polyglot workflow:

1. **Standards Exchange & Packaging (`@modelscript/exchange`)**
   - Parses `plant.dexpi.xml` via `parseDexpiPid` and verifies `V-101`, `R-201`, `E-201`, `P-201`, piping segments, and `TIC-201` / `AIC-201` instrumentation functions.
   - Parses and validates `recipe.batchml.xml` via `parseBatchMlRecipe` + `validateBatchRecipe` across all 4 `UnitProcedure` stages (`Sterilize` $\rightarrow$ `Inoculate` $\rightarrow$ `Fed-Batch Growth` $\rightarrow$ `Harvest`).
   - Parses `manifest.xml` via `parseOmexManifestXml`, constructs an in-memory `.omex` bundle with `createOmexBundle`, and validates it with `validateOmexBundle`.

2. **Stoichiometric Conservation & Dynamic FBA (`@modelscript/simulate`)**
   - Checks atom-by-atom and charge conservation across all metabolic reactions in `metabolism.sbml` using `verifyNetworkBalances`.
   - Executes fed-batch Dynamic Flux Balance Analysis (`runDynamicFba`) coupling the intracellular stoichiometric matrix to extracellular bioreactor volume $V(t)$, biomass $X(t)$, glucose uptake $S(t)$, and ethanol accumulation $P(t)$.

3. **Semantic Consistency & SHACL Audit (`@modelscript/ontology`)**
   - Loads `getBfoIofCoreAxioms()` + `getBioChemOntologyPack()` into `TableauReasoner`.
   - Projects metabolites (`CHEBI.Metabolite`), reactions (`SBO.MetabolicReaction`), bioreactor/unit equipment (`ONTOCAPE.Bioreactor`, `ONTOCAPE.HeatExchanger`, `ONTOCAPE.ProcessUnit`), and recipe references (`REC-BIOPROCESS-DT-001`), confirming OWL 2 consistency and zero SHACL violations via `reasoner.validateShacl(pack.shaclShapes)`.

4. **Headless Diagram Generation (`@modelscript/diagram`)**
   - Renders an ISA-5.1 DEXPI P&ID SVG from `plant.dexpi.xml` with thermodynamic stream overlays via `buildDexpiPidDiagram`.
   - Renders an Escher-style metabolic flux pathway SVG from `metabolism.sbml` and steady-state FBA fluxes via `buildMetabolicFluxDiagram`.

---

## Running the Verification Suite

From the repository root:

```bash
timeout 60 npx tsx --test packages/examples/bioprocess-digital-twin/verify-digital-twin.test.ts
```
