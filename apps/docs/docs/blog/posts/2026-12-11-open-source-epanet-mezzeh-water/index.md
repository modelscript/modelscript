---
title: "Simulating Syria's Urban Water Distribution Under Intermittent Power: ModelScript EPANET, Modelica Export & Mezzeh DMA Case Study"
slug: open-source-epanet-mezzeh-water
date: 2026-12-11
author: omar
tags: [epanet, water-distribution, hydraulics, pdd, wasm, syria]
featured: true
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-11-open-source-epanet-mezzeh-water/cover.jpg
description: "Clean-room ModelScript EPANET 2.2/2.3 hydraulic, PDD, water quality, MOC surge, and energy simulation in WebAssembly—explored on a synthetic 403-link Mezzeh, Damascus DMA model."
ogAlt: "Excavated municipal water distribution main and manhole infrastructure representing the synthetic 403-link Mezzeh, Damascus DMA case study"
social:
  twitter: >-
    Bismillah. Simulating a 403-link Mezzeh, Damascus water DMA under 48h intermittent power in browser via ModelScript EPANET + Modelica.Fluid export—0.0067 m RMSE vs EPANET 2.2, 5.2x faster parsing, and 1,083 DAE eqs in 10.3 ms.
  linkedin: |
    In the name of Allah, the Compassionate, the Merciful. Municipal water utilities in regions recovering from infrastructure damage and chronic grid outages face a coupled energy-and-water challenge: how to keep hillside zones pressurized when booster pumps lose power for 6–12 hours a day.

    In this post, I share a synthetic 403-link District Metered Area (DMA) model of Mezzeh, Damascus—built from open HOTOSM roads/buildings and a 30 m DEM—and show how ModelScript's clean-room EPANET 2.2/2.3 engine runs hydraulics, PDD, Lagrangian water quality, MOC water hammer, fire flow, energy audits, and direct Modelica.Fluid export right in browser WebAssembly.
  hashtags: [ModelScript, EPANET, Modelica, WaterDistribution, Hydraulics, PDD, WebAssembly, OpenSource]
---

<script setup>
import mezzehInp from "./files/mezzeh_synthetic_demo.inp?raw";
</script>

<BlogLiveEditor
  lang="epanet"
  :files="[
    { filename: 'mezzeh_synthetic_demo.inp', code: mezzehInp },
  ]"
  poster-light="/blog/assets/2026-12-11-open-source-epanet-mezzeh-water/mezzeh-poster-light.svg"
  poster-dark="/blog/assets/2026-12-11-open-source-epanet-mezzeh-water/mezzeh-poster-dark.svg"
  title="Mezzeh Synthetic DMA — 48h Intermittent Power (SYNTHETIC DEMO)"
  description="Synthetic 403-link EPANET 2.2/2.3 PDA network in Mezzeh, Damascus with two 6-hour grid-outage windows (10–16h and 34–40h)."
  domain="ModelScript EPANET 2.2/2.3 · PDA, Quality & Energy"
  figure="Figure 1"
  hint="Launch the workbench to pan the Damascus street map in Diagram, orbit the 3D terrain & satellite mesh, scrub 48h EPS trajectories in Simulation, or cross-verify against Modelica.Fluid."
  caption="The ModelScript EPANET workbench running mezzeh_synthetic_demo.inp locally in WebAssembly."
/>

In the name of Allah, the Compassionate, the Merciful. Municipal water distribution in steep, densely populated cities is inseparable from electric grid reliability. When booster stations lose power for hours at a time, gravity storage tanks drain, pressures collapse first in high-elevation neighborhoods, and intermittent pressurization introduces both customer supply shortfalls and water-quality / surge risks.

Historically, running full hydraulic, transient, fire-flow, and capital-planning studies required juggling separate proprietary tools—**WaterGEMS / HAMMER**, **InfoWater Pro**, or **InfoWorks WS Pro**—often costing thousands of dollars per seat and locked to Windows desktops. Meanwhile, pure EPANET 2.2 wrappers lack incremental IDE parsing, pressure-dependent surge/criticality workflows, and regulatory/energy analytics.

I built ModelScript's clean-room **`@modelscript/epanet`** engine—combining a columnar **`TableArena`** incremental parser, a **Minimum-Degree Sparse $LDL^T$ WebAssembly kernel**, **EPANET 2.2/2.3** PDD hydraulics, **Lagrangian water quality**, **multi-pipe MOC water hammer**, **fire flow**, **isolation criticality**, and **Darwin Designer** pipe sizing—so engineers can edit, lint, and simulate municipal networks directly in the browser or CLI.

> [!NOTE]
> **Model Transparency (`SYNTHETIC DEMO - NOT ACTUAL UTILITY GIS`):** `mezzeh_synthetic_demo.inp` is an **approximate synthetic model** constructed from public OpenStreetMap / HOTOSM street and building footprints (ODbL) and a 30 m Copernicus DEM (`EPSG:32637`)<sup><a href="#fn1">1</a></sup>. It is _not_ actual Damascus Water Establishment utility data, and serves strictly as an open technical demonstration.

---

## Try It Live: Synthetic Mezzeh DMA (403 Links, 171.9 m Relief)

The synthetic model spans **341 junctions** and **403 links** (`398` pipes, `4` zone-isolation valves, and `1` booster pump) across the slope transition from lower Mezzeh (`714.9 m`) up to Mezzeh 86 / Jabal Mezzeh (`886.8 m`), serving `180 m³/h` (`4,320 m³/day`) weighted by building footprint area. The booster pump (`PUMP_MEZZEH_MAIN`, 70% global efficiency) lifts water from a Barada-side reservoir (`RES_BARADA_INTAKE`) to an elevated hillside tank (`TANK_MEZZEH_86`, 16 m diameter, 1–7 m operating band).

Simulating **48 hours** with two **6-hour grid-outage windows** (`10–16h` and `34–40h`) under Pressure-Dependent Demand (`DEMAND MODEL PDA`: `pMin = 0 m`, `pReq = 20 m`, $\alpha = 0.5$) surfaces three clear operational dynamics:

- **Baseline vs. Outage Delivery:** During normal grid hours, PDD delivery reaches **100.0%**, while during the 6-hour booster outages system-wide delivery drops to **45.6%**—with uphill Mezzeh 86 junctions bearing the brunt of the pressure collapse (computing a sub-atmospheric numerical head deficit of `-57.9 m` mean pressure head vs. `-3.3 m` in the lower zone, indicating dewatering and air-intrusion risk below vapor pressure).
- **Hillside Tank Buffering:** `TANK_MEZZEH_86` drains **3.35 m** during the first outage, refills **+1.01 m** between hours `16–34`, and drains another **1.64 m** during the second outage.
- **Pumping Energy Intensity:** Delivering the 48-hour demand requires **5,341 kWh** (`0.709 kWh/m³` delivered against the `171.9 m` static lift + friction).

---

## Validation & Performance vs. `epanet-js`

I validated `mezzeh_synthetic_demo.inp` side-by-side against **`epanet-js`** (official US EPA EPANET 2.2 C compiled to WebAssembly) and benchmarked parsing, hydraulics, water quality, surge, fire flow, and DAE/Modelica lowering on the same model:

| Metric                                            | ModelScript (`@modelscript/epanet`)  | `epanet-js` (EPANET 2.2 WASM)          | Notes                                             |
| :------------------------------------------------ | :----------------------------------- | :------------------------------------- | :------------------------------------------------ |
| **`.inp` Parse Time**                             | **7.34 ms**                          | 38.35 ms                               | `TableArena` char-code scanner is **5.2× faster** |
| **Hydraulic Parity ($t = 0$, 341 junctions)**     | **RMSE = 0.0067 m** (Max `0.0095 m`) | Reference (`943.228 m` vs `943.218 m`) | `< 1 cm` parity across `171.9 m` relief           |
| **48h EPS (PDA) Solve**                           | 43.7 ms                              | **18.9 ms**                            | Warm-started Sparse $LDL^T$ in WASM               |
| **Lagrangian Water Quality (24h)**                | 24.0 ms                              | **4.42 ms**                            | Sub-step parcel deque (`0.115 mg/L` min Cl₂)      |
| **Multi-Pipe MOC Surge + Fire Flow (5 hydrants)** | 242.9 ms / 81.0 ms                   | Not supported                          | Peak surge `977.7 m`, `5/5` hydrants pass         |
| **DAE Lowering & Modelica Export**                | 14.0 ms / 10.3 ms                    | Not supported                          | `1,083` DAE variables & equations                 |

<p style="margin-top:2rem;padding-top:0.75rem;border-top:1px solid var(--vp-c-divider);font-size:0.78rem;line-height:1.5;color:var(--vp-c-text-3);">
  <span id="fn1"><sup>1</sup> European Space Agency (2021). <em>Copernicus Global Digital Elevation Models</em> (<code>OTSDEM.032021.4326.3</code>). Distributed by OpenTopography. <a href="https://doi.org/10.5069/G9028PQB" target="_blank" rel="noopener">doi:10.5069/G9028PQB</a> (Accessed: 2026-12-11. License: © DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018 provided under COPERNICUS by the European Union and ESA; all rights reserved). Street &amp; building footprints © OpenStreetMap / HOTOSM contributors (ODbL).</span>
</p>
