# Quadrotor Motor Pod & Avionics Generative Factory (`@examples/drone-factory`)

This end-to-end workspace demonstrates ModelScript's **Product-to-Factory Compiler** for an AS9100-certified 3-part electro-mechanical quadrotor assembly (`10,000 units/year`, `2 shifts/day`, `250 operating days/year`).

## Bill of Materials & Process Branches

[`assembly-spec.json`](./assembly-spec.json) defines a `ProductAssemblySpec` with three heterogeneous manufacturing branches converging on automated assembly:

| Part ID                                    | Part Number  | Material     | Key Features                                                    | Synthesized Route (`DIN 8580` / `QIF`)                   | Concrete Tooling & Process                              |
| ------------------------------------------ | ------------ | ------------ | --------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------- |
| `motor-bracket`                            | `DRN-MB-001` | Ti-6Al-4V    | `overhang` (45 mm), precision `bore` (22.0 ±0.02 mm, Ra 0.8 μm) | `LPBF -> Vacuum Heat Treat -> 3-Axis CNC -> CMM Inspect` | EOS M 290, Vacuum Furnace, Haas VF-2, Zeiss Contura CMM |
| `avionics-housing`                         | `DRN-AH-002` | PEEK 450G    | `thin_wall` (2.0 mm), mounting `boss` (6.0 mm)                  | `Injection Molding -> CMM Inspect`                       | Arburg Allrounder 470, Zeiss Contura CMM                |
| `flight-controller-pcb`                    | `DRN-FC-003` | FR4 / SAC305 | Fine-pitch `solder_pad` (0.5 mm, 1.27 mm)                       | `SMT Reflow Soldering -> CMM Inspect`                    | Heller 1913 Reflow Oven, Zeiss Contura CMM              |
| `join-housing-bracket`, `join-housing-pcb` | —            | Fasteners    | Mechanical joins from `avionics-housing` to bracket & PCB       | `Automated Assembly Cell` (`DIN8580:4.1`)                | Atlas Copco Servo Nutrunner Cell                        |

[`modelscript.yaml`](./modelscript.yaml) declares the `process-plan` manifest, UMP/material/tool package dependencies, shop-floor codegen targets (`gcode`, `plcopen`, `ros2`, `qif`, `aasx`), and `AS9100` qualification.

## End-to-End `msx factory` Walkthrough

Run the complete generative factory lifecycle from this workspace (or pass the path to `assembly-spec.json` from the repository root):

### 1. Auto-CAPP Synthesis & Two-Tier Specialization (`plan`)

Synthesize the DIN 8580 / QIF abstract process plan from `assembly-spec.json`, compute the annual takt budget, bind every step to validated `(ump, material, tool)` registry manifests via OWL 2 / SHACL checks, and size parallel machine multiplicity against target OEE:

```bash
msx factory plan ./assembly-spec.json
```

### 2. 3D Floor Place & Route, DRC, & OpenUSD / AML Export (`layout`)

Topologically place the specialized machine cells, insert inter-station WIP buffers, cluster cells within the `2600 mm` reach envelope of `@mfg-tool/fanuc-m20id` tending robots, route collision-free orthogonal Manhattan AGV aisles (`>= 1800 mm`), verify zero DRC violations, and emit `#usda 1.0` + AutomationML CAEX 2.15 artifacts:

```bash
msx factory layout ./assembly-spec.json --out ./build/factory-layout
```

### 3. Unified Hybrid Continuous + DES Simulation (`simulate`)

Couple continuous UMP (`L0-dae` through `L3-surrogate`) physics with the discrete-event shop-floor coordinator (`BinaryHeapEventQueue`, `CONWIP`/`KANBAN`/`PUSH` WIP control, shift calendars, operator walking travel, tool-wear changeovers, MTBF/MTTR breakdowns, and rework loops) to evaluate OEE, throughput, WIP, lead time, peak kW, and CO₂/part:

```bash
msx factory simulate ./assembly-spec.json
```

### 4. Multi-Replication Policy & Dispatch Optimization (`optimize`)

Compare WIP control policies (`PUSH`, `KANBAN`, `CONWIP`) and dispatch rules (`FIFO`, `SPT`, `EDD`, `CRITICAL_RATIO`) using Welch warmup truncation, Common Random Numbers (CRN), and adaptive 95% confidence interval replications:

```bash
msx factory optimize ./assembly-spec.json
```

### 5. Time-Sampled SimReady OpenUSD 3D Animation (`animate`)

Compile hybrid simulation events against the placed 3D layout into sorted keyframe tracks (workpieces, AGVs, robots, and station status colors) and export an AOUSD time-sampled stage (`xformOp:translate.timeSamples`, `xformOp:rotateXYZ.timeSamples`, `UsdPreviewSurface`, `UsdGeom.PointInstancer`) validated against SimReady physics gates:

```bash
msx factory animate ./assembly-spec.json --out ./build/drone-factory-animated.usda
```

### 6. Virtual Commissioning & PLC Scan-Cycle Emulation (`emulate`)

Connect deterministic OT fieldbus drivers (`ModbusTcpDriver`, `SiemensS7Driver`, `EtherNetIpDriver`) to the `PlcScanCycleEmulator` (10–50 ms deterministic scan intervals) to test conveyor interlocks, rising-edge cycle latches, and E-Stop overrides closed-loop before deploying generated `plcopen` logic to the shop floor:

```bash
msx factory emulate ./assembly-spec.json
```
