---
title: "Auditing the Great Mosque of Aleppo in the Browser: Photoreal IFC4, OpenSCAD Minaret Anchors & QIF 3.0 Metrology"
slug: open-source-ifc-scad-qif-syria-reconstruction
date: 2026-12-13
author: omar
tags: [ifc, openscad, step, qif, digital-thread, reconstruction, syria, wasm]
featured: true
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-13-open-source-ifc-scad-qif-syria-reconstruction/cover.jpg
description: "6-domain Photoreal IFC4 BIM of Aleppo's Great Mosque & 45 m minaret with MEP X-Ray, Walk (WASD), Z3 proofs, OpenSCAD anchors, and QIF 3.0 metrology."
ogAlt: "Multi-domain BIM reconstruction of the Great Mosque of Aleppo courtyard, subterranean cistern, rooftop solar microgrid, and 45 m minaret paired with OpenSCAD seismic anchor CAD and QIF 3.0 metrology"
social:
  twitter: >-
    Bismillah. Auditing a 6-domain IFC4 Great Mosque of Aleppo & 45 m minaret (Arch, Seismic, HVAC, Cistern Plumbing, Solar Microgrid & Fire) with MEP X-Ray, Walk (WASD), Z3, OpenSCAD & QIF in WebAssembly.
  linkedin: |
    In the name of Allah, the Compassionate, the Merciful. Earlier this week I modeled two pillars of civic infrastructure recovery in Syria—the 400 kV transmission grid in PSS/E and Mezzeh water distribution under chronic power outages in EPANET. Today completes the trilogy: auditable multi-discipline heritage reconstruction, seismic steel fabrication, and quality assurance.

    Historic masonry landmarks like the Great Mosque of Aleppo (Al-Jami' al-Kabir) aren't rebuilt as hollow architectural shells—structural engineers coordinate subterranean caisson foundations and post-tensioned minaret tendons; MEP teams route rainwater cisterns, manuscript conservation HVAC, concealed solar-battery microgrids, and fine water-mist fire protection without clashing with heritage stonework; steel shops fabricate seismic tie-plates; and QA teams inspect anchor lots before installation.

    In this post, I open a 3-file open-source digital thread running offline in browser WebAssembly:
    1. A synthetic LOD 350 6-domain IFC4 BIM reconstruction of the Great Mosque of Aleppo (`aleppo_great_mosque.ifc`—5,515 entities & 385 meshes across 4 storeys: subterranean 180 m³ rainwater cistern & chiller vault, pointed-arch courtyard & Prayer Hall with Mihrab/Minbar/brass chandeliers, concealed rooftop solar-LiFePO4 microgrid & conservation HVAC, fine water-mist fire protection, and a hollow-core 45 m Seljuk minaret with helical stair & 4 vertical seismic tendons) rendered in Photoreal PBR with Domain Layer filters, MEP X-Ray mode, Walk (WASD), Z3 code proofs, BVH clash detection, and a 6-zone RC thermal DAE blackout simulation.
    2. Its concealed 350 mm seismic tie-plate anchor (`minaret_seismic_anchor.scad`) compiled to ISO 10303-21 STEP AP242 B-Rep.
    3. A 30-plate QIF 3.0 inspection lot (`anchor_lot_inspection.qif`) reconciled 100% against STEP AP242 faces—catching an under-calibrated caliper (`M8107`) and an out-of-tolerance `PASS` (`M8108`).
  hashtags: [ModelScript, IFC, OpenSCAD, STEP, QIF, DigitalEngineering, Syria, WebAssembly, OpenSource]
---

<script setup>
import aleppoMosqueIfc from "./files/aleppo_great_mosque.ifc?raw";
import minaretAnchorScad from "./files/minaret_seismic_anchor.scad?raw";
import anchorLotQif from "./files/anchor_lot_inspection.qif?raw";
import bench from "../../../.vitepress/theme/data/ifc-cad-qif-blog-benchmarks.generated.json";
</script>

<BlogLiveEditor
  lang="ifc"
  :files="[
    { filename: 'aleppo_great_mosque.ifc', code: aleppoMosqueIfc, lang: 'ifc' },
    { filename: 'minaret_seismic_anchor.scad', code: minaretAnchorScad, lang: 'scad' },
    { filename: 'anchor_lot_inspection.qif', code: anchorLotQif, lang: 'qif' },
  ]"
  title="Great Mosque of Aleppo — 6-Domain Photoreal IFC4 + OpenSCAD/STEP AP242 + QIF 3.0 (SYNTHETIC DEMO)"
  description="Full-discipline reconstruction digital thread: 4-storey, 6-domain courtyard mosque & hollow-core 45 m Seljuk minaret BIM (Arch · Struct · HVAC · Plumb · Elec · Fire) with MEP X-Ray, Walk (WASD), Z3 proofs, 350 mm OpenSCAD seismic anchor, and 30-plate QIF 3.0 metrology lot."
  domain="ModelScript Multi-Domain BIM · CAD · Metrology"
  figure="Figure 1"
  hint="Click to launch WebAssembly. 1) In aleppo_great_mosque.ifc (3D tab), explore the sunlit limestone courtyard in Photoreal PBR, click MEP X-Ray or toggle Domains (Arch · Struct · HVAC · Plumb · Elec · Fire) to reveal the subterranean rainwater cistern, Haram chandeliers, solar microgrid, fire-mist piping, and internal minaret tendons + spiral stair, click Walk (WASD) to tour the Sahn, or click Auto-Repair Model. 2) Open minaret_seismic_anchor.scad for the 350 mm seismic tie-plate. 3) Open anchor_lot_inspection.qif for M8107/M8108 metrology audits."
  caption="ModelScript rendering a 6-domain LOD 350 IFC4 reconstruction of the Great Mosque of Aleppo with Domain Layer toggles and MEP X-Ray alongside OpenSCAD parametric anchors and QIF 3.0 metrology."
/>

In the name of Allah, the Compassionate, the Merciful. Earlier this week, we modeled two halves of Syria's civic lifeline infrastructure in open-source browser WebAssembly: the [400 kV transmission grid in PSS/E](/blog/2026-12-08-open-source-psse-syria-grid) and [urban water distribution in Mezzeh under chronic grid outages in EPANET](/blog/2026-12-11-open-source-epanet-mezzeh-water). This post completes the infrastructure trilogy with the third pillar: **auditable heritage and civic structural BIM, concealed seismic steel fabrication, and as-built metrology**.

Post-conflict reconstruction of historic masonry complexes, schools, and civic buildings rarely fails inside one tool—it fails inside unaudited handoffs between three silos:

1. **Building scale (BIM):** Municipal engineers, conservation architects, and independent reviewers receive locked `.rvt` archives or static PDFs—unable to inspect accessible egress widths, archival fire compartmentation, mechanical clash clearances, or summer blackout manuscript temperature holdover without desktop licenses.
2. **Fabrication scale (CAD):** Concealed stainless seismic tension plates and structural brackets are redrawn by hand from 2D drawings, breaking parametric linkage to the parent BIM girder depth.
3. **Inspection scale (Metrology):** Factory QA sheets mark `PASS` on out-of-tolerance bolt bores or use shop calipers whose calibration uncertainty violates ASME/ISO test uncertainty ratios—compromising seismic tie-ring performance before masonry installation begins.

By uniting **`@modelscript/ifc`**, **`@modelscript/scad`**, **`@modelscript/step`**, and **`@modelscript/qif`** inside one Git-versionable, WebAssembly-compiled browser workspace, every link from the courtyard pointed arch down to the 22 mm tie-rod bore becomes **machine-verifiable on open standards**.

> [!NOTE]
> **Synthetic Heritage BIM Notice:** `aleppo_great_mosque.ifc`, `minaret_seismic_anchor.scad`, and `anchor_lot_inspection.qif` form a **synthetic LOD 300–350 engineering demonstration** built from published UNESCO and Archnet dimensional proportions of the Great Mosque of Aleppo (_Al-Jami' al-Kabir_: `105 m × 77.7 m` courtyard enclosure and `45.0 m` NW Seljuk minaret) rather than official DGAM photogrammetric or laser-scan survey files.

---

## The Three-Scale Reconstruction Digital Thread

All three open-standard files share exact geometric interfaces and compile directly into ModelScript's verification and linear-memory `DAEBuilder` pipelines:

```text
  aleppo_great_mosque.ifc (IFC4 · 5,515 entities · 385 meshes · 4 Storeys · 6 Domains)
    ├─► Photoreal PBR + 6 Domain Layer Filters + MEP X-Ray + Walk (WASD) + 2D Slices
    ├─► 6 Semantic IFCDISTRIBUTIONSYSTEMs (HVAC, Cistern Water, Storm, Solar Microgrid, Lighting, Fire)
    ├─► BVH Triangle Clash Detection (ConservationDuct_D101 vs SteelTieBeam_B102)
    ├─► Z3 / SMT QF_LRA Code Packs (IBC-2024, ADA-2010, ASHRAE-90.1, NFPA-101)
    └─► lowerIfcToThermalDae() ──► 6-zone RC thermal ODE (12h archive outage test)
          │
          │  Seismic tie-beam & collar web depth = 0.35 m (350 mm)
          ▼
  minaret_seismic_anchor.scad (OpenSCAD + tag_port + .fillet)
    └─► compileScadStepFromSources() ──► ISO 10303-21 STEP AP242 B-Rep (83,116 lines)
          │
          │  Exact ADVANCED_FACE IDs (#8375, #3347, #32682, #23423, #33489, #35236, #35609)
          ▼
  anchor_lot_inspection.qif (QIF 3.0 XML, 30-plate lot)
    ├─► reconcileStepWithQif() ──► 7/7 features matched (100% digital thread)
    ├─► lintQifDocument() ──► ASME Y14.5 MMC bonus, M8107 TUR, M8108 out-of-spec PASS
    └─► lowerQifToDae() + SysML v2 / Modelica 3.x projections
```

---

## Layer 1: Six-Domain Photoreal IFC4 & Z3 Auditing of `aleppo_great_mosque.ifc`

Opening `aleppo_great_mosque.ifc` (`{{ bench.ifc.entityCount.toLocaleString() }}` IFC4 entities, `{{ bench.ifc.meshCount }}` tessellated 3D meshes, `{{ bench.ifc.triangleCount.toLocaleString() }}` triangles across `{{ bench.ifc.storeyCount }}` storeys, `{{ bench.ifc.distributionSystemCount }}` semantic `IFCDISTRIBUTIONSYSTEM` networks, and `{{ bench.ifc.spaceCount }}` thermal/egress zones) coordinates all six engineering disciplines inside browser WebAssembly:

- **Architecture (`Arch`, `145` elements):** Levantine limestone & dark **basalt _ablaq_** masonry, **pointed-arch _riwaq_ colonnades** (`IFCARBITRARYPROFILEDEFWITHVOIDS`), the 3-aisled Prayer Hall (_Haram_) with carved concave _Mihrab_, stepped cedarwood _Minbar_, _Maqam Zakariyya_ shrine enclosure, prayer carpet rows, domed _Midha'a_ ablution fountain & _Qubba_ (`IFCREVOLVEDAREASOLID`), and a **hollow-core 45 m 5-tier Seljuk minaret** housing an internal 20-step helical stone stair and flared _muqarnas_ corbel gallery (`IFCEXTRUDEDAREASOLIDTAPERED`).
- **Structural & Seismic (`Struct`, `91` elements):** Subterranean stepped strip footings & an `8.4 × 8.4 m` minaret seismic caisson mat (`Level -01` at `-3.8 m`), `85` mapped stone columns, concealed stainless perimeter seismic tie-beams (`IFCBEAM`), `4` full-height vertical post-tensioning tendons inside the hollow minaret shaft (`IFCMEMBER`), and 316L seismic anchor plates (`IFCPLATE`).
- **HVAC & Heritage Climate (`HVAC`, `21` elements):** Subterranean magnetic-bearing variable-speed chiller (`IFCCHILLER`), rooftop DOAS air-handling unit (`IFCAIRTERMINALBOX`), galvanized conservation supply/return headers (`IFCDUCTSEGMENT`), VAV balancing dampers (`IFCDAMPER`), and brass displacement diffusers (`IFCAIRTERMINAL`) stabilizing manuscript vaults.
- **Plumbing & Rainwater Cistern (`Plumb`, `28` elements):** Historic subterranean **`180 m³` rainwater & greywater harvesting cistern** (`IFCTANK`), duplex circulator booster pumps (`IFCPUMP`), sand filters (`IFCFILTER`), sub-courtyard copper distribution mains (`IFCPIPESEGMENT`), `8` radial brass _Midha'a_ ablution taps (`IFCSANITARYTERMINAL`), and `4` corner rainwater leaders connected via `IFCDISTRIBUTIONPORT` / `IFCRELCONNECTSPORTS`.
- **Electrical, Solar Microgrid & Heritage Lighting (`Elec`, `72` elements):** `18` low-profile rooftop monocrystalline solar PV panels (`IFCSOLARDEVICE`) charging a **`120 kWh` LiFePO4 battery bank** (`IFCELECTRICFLOWSTORAGEDEVICE`) and hybrid microgrid switchboard (`IFCELECTRICDISTRIBUTIONBOARD`), galvanized perimeter cable trays (`IFCCABLECARRIERSEGMENT`), armored minaret riser conduit, **`18` suspended Ottoman brass Haram chandeliers**, and `22` _riwaq_ arcade lanterns (`IFCLIGHTFIXTURE`).
- **Fire Suppression & Conservation Sensing (`Fire`, `28` elements):** Subterranean high-pressure water-mist skid, red fire-mist ring headers, **`20` low-flow fine water-mist nozzles** (`IFCFIRESUPPRESSIONTERMINAL`) protecting manuscripts and cedar roofs without bulk water damage, and `6` optical smoke / IoT microclimate conservation sensors (`IFCSENSOR`).

Four automated audits and visual modes run immediately in the browser:

1. **Photoreal PBR + Domain Layer Filters + `MEP X-Ray` + `Walk (WASD)`:** Toggle individual **`Domains`** pills (`Arch · Struct · HVAC · Plumb · Elec · Fire`), click **`MEP X-Ray`** to ghost the stone shell to translucent glass and inspect subterranean cistern piping, internal minaret seismic tendons, Haram chandeliers, solar trays, and fire-mist headers in situ, or click **`Walk (WASD)`** to stroll across the sunlit marble _Sahn_ at eye level (`1.65 m`).
2. **BVH + Narrow-Phase 3D Clash Detection (`detectIfcClashes`):** Scanning all `{{ bench.ifc.meshCount }}` multi-domain meshes (including hollow minaret shafts, internal tendons, and port-connected MEP runs) in **`{{ bench.ifc.timingsMs.clashDetect }} ms`**, ModelScript isolates **1 hard 3D clash** in the East Archive ceiling bay: conservation supply duct `ConservationDuct_D101` penetrates retrofit tie beam `SteelTieBeam_B102` by `80 mm`—with zero false-positive collisions across the other `383` architectural, structural, and MEP elements.
3. **Formal Building-Code Verification (`IBC-2024`, `ADA-2010`, `ASHRAE-90.1-2022`, `NFPA-101`):** Compiling `QF_LRA` SMT-LIB 2 constraints in **`{{ bench.ifc.timingsMs.z3Verify }} ms`** proves **ASHRAE 90.1-2022** envelope compliance (`U_wall = 0.34 W/m²K` breathable aerogel-lime conservation lining) and `>= 2.1 m` overhead MEP headroom across all storeys, while catching **two deterministic life-safety defects**:
   - **Egress (`ADA-2010` / `IBC-2024`):** Service door `Haram_SideDoor` (`#882`) has a clear leaf width of `0.760 m < 0.813 m` (`32 in` accessible minimum).
   - **Fire Compartmentation (`IBC-2024` / `NFPA-101`):** Wall `Archive_FirePartition` (`#4702`) dividing the Prayer Hall (`ZoneA`) from `Room_Archive_Museum` (`ZoneB`) lacks a `FireRating` property (`0.00 hr < 1.00 hr` required), also triggering lint **`IFC5004`**.
   - Simultaneously, 2D floorplan Dijkstra routing confirms all **`{{ bench.ifc.egress.verifiedSpaces }}/{{ bench.ifc.spaceCount }}`** spatial zones reach exterior portals within **`{{ bench.ifc.egress.maxDistanceM }} m`** (`{{ bench.ifc.egress.haramDistanceM }} m` from the central Prayer Hall).
4. **Conservation Thermal DAE Under Grid Outages (`lowerIfcToThermalDae`):** In **`{{ bench.ifc.timingsMs.thermalLower }} ms`**, `lowerIfcToThermalDae` compiles the `6` `IFCSPACE` volumes and `IFCRELSPACEBOUNDARY` conductances into a `{{ bench.ifc.thermalDae.equationCount }}`-equation RC thermal DAE (`{{ bench.ifc.thermalDae.totalDesignHeatFluxW.toLocaleString() }} W` total envelope heat flux). Simulating a **12-hour `{{ bench.ifc.thermalDae.outdoorTempC }} °C` summer outage** (`{{ bench.ifc.thermalDae.thermalSim }} ms`) projects `Room_Archive_Museum` rising only from **`{{ bench.ifc.thermalDae.archiveStartTempC }} °C`** to **`{{ bench.ifc.thermalDae.archive12hOutageTempC }} °C`** (`+{{ bench.ifc.thermalDae.archiveRiseC }} °C`) while the rooftop solar + `120 kWh` LiFePO4 microgrid sustains standby dehumidification.

Clicking **Auto-Repair Model** in the 3D toolbar widens `Haram_SideDoor`, assigns `FireRating = '2 hr'` to `Archive_FirePartition`, and lifts `ConservationDuct_D101` clear of `SteelTieBeam_B102`—turning **4/4 code packs green** with **0 clashes** and **0 lints**.

---

## Layer 2: Minaret Seismic Anchor CAD (`minaret_seismic_anchor.scad` → STEP AP242)

Inside `aleppo_great_mosque.ifc`, `SteelTieBeam_B102` and `Minaret_Seismic_Anchor_Plate` carry a `0.35 m` (`350 mm`) tie-plate web depth. Rather than drafting the stainless masonry tie-plate separately in a proprietary tool, `minaret_seismic_anchor.scad` parameterizes `tie_beam_web_depth = 350`, `plate_thickness = 16`, a `2×2` austenitic 316L rod bore pattern (`22.0 mm`), `.fillet(4.0)` stiffening ribs, and typed mechanical boundary ports (`tag_port("ring_tension_load", ...)` and `tag_port("masonry_bearing", ...)`).

Running `lintScad` confirms **0 semantic lint errors** in **`{{ bench.scad.lintMs }} ms`**, and `compileScadStepFromSources` compiles the B-Rep into a **`{{ bench.scad.stepKb }} KB`** (`{{ bench.scad.stepLines.toLocaleString() }}` lines) **ISO 10303-21 STEP AP242** exchange model in **`{{ bench.scad.stepCompileMs }} ms`**.

---

## Layer 3: Digital Metrology & Fabrication QA (`anchor_lot_inspection.qif`)

`anchor_lot_inspection.qif` logs a **30-plate fabrication lot** (`{{ bench.qif.actualCount }}` actuals across `{{ bench.qif.characteristicCount }}` GD&T characteristics). Every nominal datum and cylinder feature binds directly to the exact STEP AP242 `ADVANCED_FACE` entity IDs emitted by `minaret_seismic_anchor.scad` (`#8375`, `#3347`, `#32682`, `#23423`, `#33489`, `#35236`, `#35609`):

- **100% STEP AP242 Reconciliation:** `reconcileStepWithQif` scans all `{{ bench.qif.stepReconciliation.totalStepEntitiesScanned.toLocaleString() }}` STEP entities and matches **`{{ bench.qif.stepReconciliation.matchedCount }}/{{ bench.qif.featureCount }}` (`{{ bench.qif.stepReconciliation.coveragePct }}%`)** features with zero `M8109` orphan errors.
- **Exact ASME Y14.5 `MMC` Bonus Tolerance:** On Anchor `ALP-ANC-009` (`ACT_09`), a tie-rod bore measured at `0.48 mm` true position exceeds the `0.40 mm` base zone—yet its actual diameter is `22.18 mm` (above the `22.00 mm` `MMC` size), granting **`+{{ bench.qif.mmcVerification.plate009.bonusTolMm }} mm` bonus tolerance** (`{{ bench.qif.mmcVerification.plate009.effectiveTolMm }} mm` effective), so it **legally passes**.
- **Catching an Erroneous `PASS` (`M8108`):** On Anchor `ALP-ANC-014` (`ACT_14`), the bore diameter is `22.05 mm` (`+{{ bench.qif.mmcVerification.plate014.bonusTolMm }} mm` bonus → `{{ bench.qif.mmcVerification.plate014.effectiveTolMm }} mm` effective tolerance), yet the measured position deviation is **`{{ bench.qif.mmcVerification.plate014.measuredPosMm }} mm`** while marked `PASS`. `lintQifDocument` immediately flags **`M8108` (`qif-out-of-tolerance-actual`)**.
- **Catching Under-Calibrated Gauges (`M8107`) & SPC Capability:** Characteristic `C_POS_H2` was inspected with a shop caliper (`U = 0.080 mm`), yielding **`TUR = 2.50:1 < 4.0:1`** (`M8107`). Meanwhile, `evaluateQifSpc` computes lot capability in **`{{ bench.qif.timingsMs.spc }} ms`** ($C_{pk} = 0.602$ on `C_POS_H1` due to `ALP-ANC-014` vs $C_{pk} = 2.333$ on datum flatness `C_FLAT_A`).

---

## Reproducible Benchmarks

All numbers below were generated directly from the co-located workspace files via `npx tsx apps/docs/scripts/gen-ifc-cad-qif-blog-benchmarks.ts`:

| Pipeline Stage                           | Engine                                        | Output / Finding                                                                                                                                                                                                                  | Median Time                                                                                                                |
| :--------------------------------------- | :-------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **IFC4 Index + 3D Geometry + 2D Slices** | `@modelscript/ifc`                            | `{{ bench.ifc.entityCount }}` entities · `{{ bench.ifc.meshCount }}` meshes (`{{ bench.ifc.triangleCount.toLocaleString() }}` tris) · `{{ bench.ifc.storeyCount }}` storeys                                                       | `{{ bench.ifc.timingsMs.index }}` / `{{ bench.ifc.timingsMs.tessellate }}` / `{{ bench.ifc.timingsMs.floorplanSlice }} ms` |
| **3D Clash + Z3 Code Proofs**            | `detectIfcClashes` + `verifyIfcBuildingCodes` | Pre-fix: `1` clash, `3/4` packs fail · Post-fix: `0` clashes, `4/4` pass                                                                                                                                                          | `{{ bench.ifc.timingsMs.clashDetect }}` / `{{ bench.ifc.timingsMs.z3Verify }} ms`                                          |
| **Thermal DAE Lowering + 12h Outage**    | `lowerIfcToThermalDae` + `simulateArena`      | `{{ bench.ifc.thermalDae.zoneCount }}` zones, `{{ bench.ifc.thermalDae.equationCount }}` eqs · Archive reaches `{{ bench.ifc.thermalDae.archive12hOutageTempC }} °C`                                                              | `{{ bench.ifc.timingsMs.thermalLower }}` / `{{ bench.ifc.timingsMs.thermalSim }} ms`                                       |
| **OpenSCAD Lint + STEP AP242 Export**    | `@modelscript/scad`                           | `{{ bench.scad.lintCount }}` lints · `{{ bench.scad.stepKb }} KB` (`{{ bench.scad.stepLines.toLocaleString() }}` STEP lines)                                                                                                      | `{{ bench.scad.lintMs }}` / `{{ bench.scad.stepCompileMs }} ms`                                                            |
| **QIF Parse + Lint + SPC**               | `@modelscript/qif`                            | `M8107` + `M8108` caught · `97.0%` lot pass · `22` DAE vars/eqs                                                                                                                                                                   | `{{ bench.qif.timingsMs.parse }}` / `{{ bench.qif.timingsMs.lint }}` / `{{ bench.qif.timingsMs.spc }} ms`                  |
| **STEP AP242 ↔ QIF 3.0 Reconciliation**  | `reconcileStepWithQif`                        | `{{ bench.qif.stepReconciliation.matchedCount }}/{{ bench.qif.featureCount }}` (`{{ bench.qif.stepReconciliation.coveragePct }}%`) across `{{ bench.qif.stepReconciliation.totalStepEntitiesScanned.toLocaleString() }}` entities | `{{ bench.qif.timingsMs.stepReconcile }} ms`                                                                               |

---

## Git CI for Public & Heritage Reconstruction

Every verification above also runs headlessly from the CLI (`msx ifc`, `msx scad`, `msx qif`), turning public and heritage engineering review into a **deterministic Git pull-request gate**:

- Every revision to a heritage or civic BIM model runs **IFC4 clash detection and Z3 code verification**,
- Re-compiles concealed seismic brackets into **STEP AP242 fabrication packages** directly from parametric `.scad` code, and
- Audits incoming **QIF 3.0 inspection lots** against exact CAD face IDs—with zero proprietary license seats and a permanent public audit trail.
