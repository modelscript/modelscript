# OpenIPSL 3.1.0 Multi-Engine Cross-Verification (`openipsl-parity`)

Reproducible 5-engine transient cross-verification comparing:

1. **OpenModelica (`omc`) + OpenIPSL 3.1.0** (compiled C binary CSV reference)
2. **ModelScript OpenIPSL 3.1.0** (`@modelscript/modelica` + `@modelscript/simulate` using `radau5`, projected from `.raw`/`.dyr` via `projectPsseToOpenIpsl`)
3. **CURENT ANDES 2.0.0** (open-source Python PSS/E `.raw`/`.dyr` transient simulator)
4. **ModelScript PSS/E-Compat (6th-order DAE)** (`@modelscript/psse` `solverMode: "dae_ida"` lowering `.raw`/`.dyr` directly to `DAEBuilder`)
5. **ModelScript PSS/E-Compat (fast screening)** (`@modelscript/psse` reduced-order RK4 screening solver)

## Accuracy Summary (`reports/openipsl-parity.json`)

| Benchmark                       | Reference Signal |       MS OpenIPSL vs OMC       |        ANDES 2.0 vs OMC        | MS PSS/E-Fast vs OMC |    MS PSS/E-6th DAE vs OMC     | Signals Passing |
| :------------------------------ | :--------------- | :----------------------------: | :----------------------------: | :------------------: | :----------------------------: | :-------------: |
| **WSCC IEEE 9-Bus** _(9B / 3G)_ | `bus_1.v`        | **0.00004 pu** _(max 0.00023)_ |   0.00416 pu _(event step)_    |      0.00769 pu      | **0.00006 pu** _(max 0.00015)_ |   **21 / 21**   |
| **Kundur 2-Area** _(11B / 4G)_  | `bus_1.v`        | **0.00004 pu** _(max 0.00013)_ | **0.00020 pu** _(max 0.00043)_ |      0.00120 pu      | **0.00025 pu** _(max 0.00055)_ |   **22 / 22**   |

## Separated Timing Breakdown (Setup / Compilation vs. Simulation)

| Benchmark                | Engine                                   |    Setup / Flatten / FE+BE    |        BLT Prep / Codegen+GCC         |   **Simulation Only**    | **Total Wall Time** |
| :----------------------- | :--------------------------------------- | :---------------------------: | :-----------------------------------: | :----------------------: | :-----------------: |
| **WSCC IEEE 9-Bus**      | ModelScript PSS/E-Compat (fast)          |     2.2 ms _(power flow)_     |                   —                   |        **8.0 ms**        |     **10.2 ms**     |
|                          | ModelScript PSS/E-Compat (6th-order DAE) |     _(included in total)_     |         _(included in total)_         |            —             |    **101.4 ms**     |
|                          | ModelScript OpenIPSL (`radau5`)          |    1,224.1 ms _(flatten)_     |         177.2 ms _(BLT/prep)_         |       **71.6 ms**        |   **1,472.9 ms**    |
|                          | OpenModelica (`omc`)                     |      342.8 ms _(FE+BE)_       | 555.5 ms _(65.8 codegen + 489.7 gcc)_ | **33.5 ms** _(C binary)_ |   **1,476.9 ms**    |
|                          | CURENT ANDES 2.0.0                       | 340.5 ms _(load + PF + init)_ |                   —                   |   **219.4 ms** _(TDS)_   |    **969.0 ms**     |
| **Kundur 2-Area 11-Bus** | ModelScript PSS/E-Compat (fast)          |     0.3 ms _(power flow)_     |                   —                   |        **6.0 ms**        |     **6.3 ms**      |
|                          | ModelScript PSS/E-Compat (6th-order DAE) |     _(included in total)_     |         _(included in total)_         |            —             |     **95.4 ms**     |
|                          | ModelScript OpenIPSL (`radau5`)          |     736.8 ms _(flatten)_      |         179.8 ms _(BLT/prep)_         |       **69.1 ms**        |    **985.7 ms**     |
|                          | OpenModelica (`omc`)                     |      282.3 ms _(FE+BE)_       | 563.6 ms _(81.4 codegen + 482.2 gcc)_ | **30.5 ms** _(C binary)_ |   **1,515.0 ms**    |
|                          | CURENT ANDES 2.0.0                       | 345.2 ms _(load + PF + init)_ |                   —                   |   **195.5 ms** _(TDS)_   |    **939.7 ms**     |

## 5-Engine Trajectory & Divergence Plots

### WSCC IEEE 9-Bus

![WSCC IEEE 9-Bus Multi-Engine Parity](reports/ieee9-parity.svg)

### Kundur 2-Area 11-Bus

![Kundur 2-Area 11-Bus Multi-Engine Parity](reports/kundur2area-parity.svg)

## Files

- **Inputs (`.raw` / `.dyr`)**:
  - `data/ieee9.raw`, `data/ieee9.dyr`
  - `data/kundur2area.raw`, `data/kundur2area.dyr`
- **Projected OpenIPSL 3.1.0 Models (`.mo`)**:
  - `models/IEEE9_OpenIPSL.mo`
  - `models/Kundur2Area_OpenIPSL.mo`
- **Verified Outputs & Plots**:
  - `reports/openipsl-parity.json`
  - `reports/ieee9-parity.svg`
  - `reports/kundur2area-parity.svg`

## Reproducing Locally

Requires `OpenIPSL 3.1.0`, `Modelica 4.1.0`, `omc`, and optionally `andes` (in `.cache/andes-venv` or `python3`):

```bash
cd packages/lsp
npx tsx ../examples/openipsl-parity/scripts/run-parity.ts
```
