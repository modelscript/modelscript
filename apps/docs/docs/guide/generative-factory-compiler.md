---
title: Generative Factory Compiler
description: "Compile multi-part electro-mechanical product specs (STEP, QIF, SysML v2, BoM) into two-tier CAPP plans, 3D DRC-checked factories, hybrid UMP+DES simulations, OpenUSD animations, and PLC virtual commissioning."
---

# Generative Factory Compiler

ModelScript extends the compiler-driven digital thread from individual [Unit Manufacturing Processes (UMPs)](/guide/unit-manufacturing-processes) to full **Product-to-Factory compilation**. Given a multi-part electro-mechanical product specification, `@modelscript/manufacturing`, `@modelscript/cad`, and `@modelscript/scada` synthesize, balance, place, route, simulate, animate, and virtually commission a complete automated 3D factory.

---

## 1. Chip PDK-to-GDSII vs. MPDK-to-Factory Analogy

Just as [Digital EDA & Open PDKs](/guide/digital-eda-and-pdks) compile behavioral RTL into a DRC-clean physical GDSII layout using a foundry Process Design Kit (PDK), the **Generative Factory Compiler** compiles a multi-part product specification into a DRC-clean, physically simulated 3D factory using a **Manufacturing Process Design Kit (MPDK)**:

| Compiler Stage              | Chip Silicon (`@modelscript/eda` + PDK)             | Automated 3D Factory (`@modelscript/manufacturing` + MPDK)                                                 |
| --------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **Design Entry**            | Verilog / VHDL / EDIF netlists                      | STEP AP242, QIF 3.0, SysML v2, and BoM (`ProductAssemblySpec`)                                             |
| **Tech Mapping & Binding**  | AIG synthesis + Liberty (`.lib`) standard cells     | Two-tier Auto-CAPP: `Ideal*` archetypes $\rightarrow$ `@mfg-process/*`, `@mfg-material/*`, `@mfg-tool/*`   |
| **Place & Route**           | Floorplanning, cell placement, clock/signal routing | Topological cell placement, `2600 mm` URDF robot clustering, orthogonal AGV aisles                         |
| **DRC & Signoff**           | Geometry DRC, LVS, affine STA, SAT LEC              | Factory DRC (`OVERLAP`, `BOUNDS`, `POWER`, `AISLE`), IOF/SHACL checks, OEE & safety verification           |
| **Simulation & Timing**     | 4-state waveform simulation & STA corners           | Unified hybrid continuous UMP (`L0`–`L3`) + DES intralogistics, shifts, and Weibull/Welch/CRN stats        |
| **Tapeout & Commissioning** | Binary GDSII & VCD waveforms                        | SimReady OpenUSD (`.usda`), AutomationML CAEX 2.15, G-code, PLCopen XML, ROS 2, QIF, AASX, & PLC emulation |

```
STEP / QIF / SysML v2 / BoM
    │
    ▼  Feature Recognition (extractProductSpecFromStepAndQif / extractProductSpecFromSysmlAndBom)
ProductAssemblySpec
    │
    ▼  Tier-1 Auto-CAPP (synthesizeAbstractProcessPlan)
AbstractProcessPlan (DIN 8580 / QIF DAG + IdealMachineArchetypes + Takt Budget)
    │
    ▼  Tier-2 Specialization (specializeProcessPlan + validateUmpBinding + executeUmp)
SpecializedFactoryPlan (Concrete MPDK Packages + OEE Machine Multiplicity)
    │
    ├──► 3D Place & Route + DRC (placeFactoryCells → validateFactoryDrc → routeFactoryMaterialHandling)
    │       └──► SimReady OpenUSD (.usda) & AutomationML CAEX 2.15 (.aml)
    │
    ├──► Unified Hybrid UMP + DES Simulation (runHybridFactorySimulation)
    │       └──► Time-Sampled OpenUSD Animation (compileFactoryAnimationBundle → exportTimeSampledFactoryUsda)
    │
    └──► Shop-Floor Codegen & Virtual Commissioning (PLCopen + Fieldbus Drivers + PlcScanCycleEmulator)
```

---

## 2. Feature Recognition (STEP / QIF / SysML v2 / BoM)

The front end normalizes heterogeneous engineering inputs into a canonical `ProductAssemblySpec` containing `ProductPartSpec` entries, typed `ProductFeatureSpec` tolerances, and `AssemblyJoinConstraint` edges (`fastener`, `weld`, `press_fit`, `adhesive`, `solder`):

- **STEP AP242 + QIF 3.0 (`extractProductSpecFromStepAndQif`)**: Parses STEP `PRODUCT`, `CARTESIAN_POINT` bounding boxes, `B_SPLINE_SURFACE_WITH_KNOTS`, `CYLINDRICAL_SURFACE`, and `ADVANCED_FACE` entities into `ManufacturingFeatureKind` tags (`overhang`, `bore`, `pocket`, `thin_wall`, `boss`, `sheet_bend`, `solder_pad`, `planar_face`), then binds QIF 3.0 XML `<CharacteristicDefinition>` nominal values, bilateral tolerances, and target surface roughness $R_a$.
- **SysML v2 + BoM (`extractProductSpecFromSysmlAndBom`)**: Extracts `part def` blocks, `part` usages, and `connect` statements (converting assembly connections into `AssemblyJoinConstraint` joins) and merges structured Bill-of-Materials rows (`partNumber`, `material`, `annualVolume`, `kind`).

See [`packages/examples/drone-factory/assembly-spec.json`](https://github.com/modelscript/modelscript) (created via `createReferenceDroneAssemblySpec()`) for a complete 3-part electro-mechanical assembly (`motor-bracket` in Ti-6Al-4V, `avionics-housing` in PEEK 450G, and `flight-controller-pcb` in FR4 / SAC305 joined by two mechanical fasteners).

---

## 3. Two-Tier Auto-CAPP & Specialization

Rather than hard-coding machine brands directly into product specifications, ModelScript compiles process plans in two decoupled tiers:

### Tier 1: Abstract DIN 8580 / QIF Synthesis (`synthesizeAbstractProcessPlan`)

Each part's recognized features and material hint are mapped to a process-agnostic DAG of `AbstractUmpStep` nodes backed by **Ideal Machine Archetypes** (`IdealLPBF`, `IdealFurnace`, `IdealVMC`, `IdealMoldingPress`, `IdealServoPress`, `IdealReflowOven`, `IdealInspectionCMM`, `IdealAssemblyStation`):

- **Complex Ti-6Al-4V / Inconel with overhangs**: `lpbf` (`DIN8580:1.1`) $\rightarrow$ `heat-treat` (`DIN8580:6.1`) $\rightarrow$ `cnc` (`DIN8580:3.2`) $\rightarrow$ `inspect` (`QIF:3.0`)
- **Thin-wall / boss polymer**: `molding` (`DIN8580:1.2`) $\rightarrow$ `inspect`
- **Sheet-metal bends**: `forming` (`DIN8580:2.2`) $\rightarrow$ `inspect`
- **Solder pads / PCB**: `joining` (`DIN8580:4.7` SMT reflow) $\rightarrow$ `inspect`
- **Prismatic metal**: `cnc` (`DIN8580:3.2`) $\rightarrow$ `inspect`
- **Assembly joins**: `joining` (`DIN8580:4.1` or `4.7`) depending on the joined parts' final `inspect` steps.

The synthesizer also computes the plant takt budget from annual demand and shift schedule:

$$\text{availableSecPerYear} = \text{shiftsPerDay} \times 8 \times 3600 \times \text{operatingDaysPerYear}, \qquad \text{taktTimeSec} = \frac{\text{availableSecPerYear}}{\text{targetUnitsPerYear}}$$

### Tier 2: MPDK Binding & Line Balancing (`specializeProcessPlan`)

`specializeProcessPlan` resolves each `AbstractUmpStep` against concrete registry manifests (`@mfg-process/*`, `@mfg-material/*`, `@mfg-tool/*`), checks material/tool traits, capability envelopes, and OWL 2 / SHACL shapes via `validateUmpBinding`, evaluates step physics (`executeUmp`) for cycle time and energy, and sizes parallel machine counts against target OEE:

$$\text{requiredMachines} = \max\!\left(1,\; \left\lceil \frac{\text{cycleTimeSec}}{\text{taktTimeSec} \times \text{targetOee}} \right\rceil\right)$$

```ts
import {
  createReferenceDroneAssemblySpec,
  specializeProcessPlan,
  synthesizeAbstractProcessPlan,
} from "@modelscript/manufacturing";

const spec = createReferenceDroneAssemblySpec();
const abstractPlan = synthesizeAbstractProcessPlan(spec);
const specialized = specializeProcessPlan(abstractPlan, {
  targetOee: 0.85,
  fidelity: "L0-dae",
});
```

---

## 4. 3D Factory Place & Route, DRC, URDF Robot Reach & AGV Aisles

The physical layout engine transforms specialized station counts and inter-station `FactoryFlowEdge` flows into a coordinate-accurate 3D plant (`FactoryLayoutModel`):

1. **Topological Cell Placement (`placeFactoryCells`)**: Orders stations by material flow topology, allocates per-machine operator and maintenance clearances, inserts inter-station `PlacedBuffer` WIP racks, and sizes the `FactoryFloorShell` (`widthMm`, `depthMm`, `ceilingHeightMm`, `aisleWidthMm`, `maxPowerKw`, `loadingDockMm`, `shippingDockMm`).
2. **Design-Rule Checking (`validateFactoryDrc`)**: Verifies every layout against four physical constraints:
   - `DRC_OUT_OF_BOUNDS`: All stations, buffers, and robots lie inside the building envelope.
   - `DRC_CLEARANCE_OVERLAP`: Station footprint + operator/maintenance clearance bounding boxes are disjoint.
   - `DRC_POWER_EXCEEDED`: Sum of installed station power does not exceed `shell.maxPowerKw`.
   - `DRC_AISLE_TOO_NARROW`: Main aisle width satisfies `MIN_AISLE_WIDTH_MM` ($\ge 1800\text{ mm}$).
3. **URDF Robot Clustering & AGV Routing (`routeFactoryMaterialHandling`)**: Greedily clusters stations within `ROBOT_REACH_MM` (`2600 mm`) around `@mfg-tool/fanuc-m20id` (`ROBOT_URDF_PACKAGE`) tending robots placed outside machine enclosures, and routes collision-free orthogonal Manhattan `AgvPathEdge` guidepaths between docks, buffers, and cells.
4. **Scene & Plant Exchange (`exportFactoryLayoutToUsda`, `exportFactoryLayoutToAml`)**: Exports an AOUSD `#usda 1.0` stage (`FloorShell`, `Stations`, `Robots`, `Buffers`, `AgvCorridors` with `UsdPreviewSurface` PBR materials) and an AutomationML CAEX 2.15 XML hierarchy.

---

## 5. Unified Hybrid Simulation (UMP + PLCopen + DES)

`runHybridFactorySimulation` couples continuous multi-fidelity UMP execution (`L0-dae` through `L3-surrogate`) with an event-driven discrete-event simulator (`BinaryHeapEventQueue` ordered deterministically by `(timeSec, id)` and seeded with Mulberry32 `createSeededRng`):

- **Continuous + Discrete Coupling**: Every part batch arriving at a station invokes `UmpExecutionEngine` to advance its `WorkpieceState` (updating dimensional features, residual stress, $R_a$, energy, CO₂, and progressive `toolWear`), while tracking sweep-line `peakPowerKw`, `availability`, `performance`, `quality`, `oee`, `meanWip`, `meanLeadTimeSec`, and `bottleneckStationId`.
- **Material Flow Policies & Dispatching**: Supports `PUSH`, `KANBAN` (inter-station queue cap), and `CONWIP` (plant-wide WIP cap) alongside `FIFO`, `SPT`, `EDD`, and `CRITICAL_RATIO` dispatching rules and sequence-dependent `ChangeoverMatrix` lookups (`lookupChangeoverSec`).
- **Shop-Floor Realism**: Models automatic tool-wear changeovers (`toolWear >= 0.85`), exponential MTBF/MTTR breakdowns, QIF in-spec checks with bounded rework/scrap branching, accumulating and non-accumulating conveyors (`simulateConveyorTransfer`), deadlock-free single-occupancy `AgvFleetManager` node reservations with `< 20%` battery recharge dispatch, and `WorkforcePool` shift windows (including overnight shifts), operator skill matching, and walking travel delays.
- **Statistical Rigour (`@modelscript/manufacturing`)**:
  - `fitDistribution`: Fits Exponential, Normal, Lognormal, and method-of-moments Weibull distributions, selecting the candidate with minimum Kolmogorov-Smirnov distance.
  - `detectWelchWarmupIndex`: Applies Welch's moving-average smoothing to identify steady-state warmup truncation indices.
  - `runReplicatedExperiment`: Runs independent or Common Random Numbers (CRN) seeded replications until the 95% confidence interval half-width ratio meets `targetHalfWidthRatio`.

---

## 6. Time-Sampled SimReady OpenUSD Animation & Virtual Commissioning

### Time-Sampled OpenUSD Playback

1. `compileFactoryAnimationBundle` maps discrete `AnimationEventInput` records (workpieces, AGVs, robots, stations) onto the placed `FactoryLayoutModel`, resolving station/dock coordinates, computing travel yaw (`rotationDeg`), and assigning semantic status colors (`#22C55E` active, `#3B82F6` in transit, `#F59E0B` warning/blocked, `#EF4444` fault/scrap, `#10B981` completed).
2. `exportTimeSampledFactoryUsda` (`@modelscript/cad`) emits AOUSD-compliant `#usda 1.0` stages with `xformOp:translate.timeSamples`, `xformOp:rotateXYZ.timeSamples`, `UsdPreviewSurface` materials, and `UsdGeom.PointInstancer` batches (scaling millimeter coordinates to meters), ready for `validateSimReadyUsd` verification.

### Closed-Loop Virtual Commissioning (`@modelscript/scada`)

Before deploying generated `plcopen` IEC 61131-3 logic to physical hardware, ModelScript closes the loop between simulated plant telemetry and deterministic OT fieldbus drivers:

- **OT Fieldbus Drivers**: `ModbusTcpDriver` (`MODBUS_TCP`), `SiemensS7Driver` (`SIEMENS_S7`), and `EtherNetIpDriver` (`ETHERNET_IP`) inherit `FieldbusScadaDriver`, enforcing connection-gated fail-closed coil/register writes (`writeOutputCoilOrRegister`) and live tag subscriptions.
- **Deterministic Scan-Cycle Emulator**: `PlcScanCycleEmulator` executes repeatable `10–50 ms` PLC scan cycles (`read inputs -> execute user program -> update outputs`) via `stepScanCycle()` and `runCycles()`, verifying conveyor interlocks, rising-edge latches, and E-Stop overrides against the fieldbus driver.

```ts
import { ModbusTcpDriver, PlcScanCycleEmulator } from "@modelscript/scada";

const driver = new ModbusTcpDriver("modbus://127.0.0.1:502");
await driver.connect();

const emulator = new PlcScanCycleEmulator(
  driver,
  {
    scanIntervalMs: 20,
    bindings: [
      { tagId: "DI.PhotoEye", direction: "input", initialValue: false },
      { tagId: "DI.EStop", direction: "input", initialValue: false },
      { tagId: "DO.ConveyorRun", direction: "output", initialValue: false },
    ],
  },
  (inputs, state) => {
    if (inputs["DI.EStop"] === true) {
      state["latched"] = false;
    } else if (inputs["DI.PhotoEye"] === true) {
      state["latched"] = true;
    }
    return { "DO.ConveyorRun": state["latched"] === true };
  },
);
```

---

## 7. `msx factory` CLI & `factory_*` MCP Tools

Drive the full Product-to-Factory workflow from the CLI (`packages/examples/drone-factory/`) or via Model Context Protocol agents:

```bash
msx factory plan ./assembly-spec.json
msx factory layout ./assembly-spec.json
msx factory simulate ./assembly-spec.json
msx factory optimize ./assembly-spec.json
msx factory animate ./assembly-spec.json
msx factory emulate ./assembly-spec.json
```

| CLI Subcommand         | MCP Tool           | Pipeline Stage & Outputs                                                                                     |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `msx factory plan`     | `factory_plan`     | Feature recognition + two-tier CAPP specialization, `validateUmpBinding` checks, takt & machine sizing       |
| `msx factory layout`   | `factory_layout`   | Topological cell placement, DRC audit, URDF robot clustering, AGV routing, OpenUSD & AML export              |
| `msx factory simulate` | `factory_simulate` | Coupled continuous UMP + DES plant simulation (OEE, throughput, WIP, peak kW, CO₂/part, bottleneck)          |
| `msx factory optimize` | `factory_optimize` | Multi-replication `PUSH`/`KANBAN`/`CONWIP` & dispatch policy search with Welch warmup & CRN stats            |
| `msx factory animate`  | `factory_animate`  | Time-sampled SimReady OpenUSD (`.usda`) animation stage + `UsdGeom.PointInstancer` validation                |
| `msx factory emulate`  | `factory_emulate`  | Closed-loop OT fieldbus (`MODBUS_TCP`, `SIEMENS_S7`, `ETHERNET_IP`) + deterministic PLC scan-cycle emulation |
