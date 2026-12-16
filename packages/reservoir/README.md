# @modelscript/reservoir

Unified subsurface reservoir engineering workflow package spanning all four operational pillars across `@modelscript/eclipse`, `@modelscript/intersect`, `@modelscript/tnavigator`, `@modelscript/cmg`, and `@modelscript/nexus`:

1. **Core Modeling Operations (`src/modeling/`)**
   - Static-to-dynamic Discrete Fracture Network (DFN) upscaling (`upscaleDfnToDualPorosity`) with Oda crack-tensor permeability and Kazemi/Gilman-Kazemi/Coats $\sigma$ shape factors.
   - Peng-Robinson EOS tuning (`tunePengRobinsonEos`) and matrix/fracture SCAL relative permeability & capillary pressure fitting (`fitScalCurves`).
   - Ensemble Smoother with Multiple Data Assimilation (`runEsMdaHistoryMatch`) and Latin Hypercube UQ / Tornado sensitivity analysis (`runReservoirUqAnalysis`).
2. **Reservoir Surveillance & Optimization (`src/surveillance/`)**
   - Production & pressure monitoring (`analyzeProductionSurveillance`) with Chan WOR-derivative fracture breakthrough diagnostics and Hall injector drift plots.
   - Well intervention & workover economics evaluation (`evaluateWorkoverCandidates`: water/gas shut-off, acidizing stimulation, reperforation).
   - EOR / IOR screening (`screenEorStrategies`: waterflood, miscible CO2/gas injection, WAG ratio optimization, thermal steamflood) with fracture-bypass tracking.
3. **Field Development Planning (`src/fdp/`)**
   - Infill well placement & trajectory optimization (`optimizeInfillPlacement`) including DFN-perpendicular horizontal azimuth scoring.
   - PROSPER-compatible artificial lift design (`designArtificialLift`: ESP sizing, gas-lift valve GLR optimization, `VFPPROD` table generation, lift-onset year).
   - Surface gathering network bottleneck coupling (`analyzeSurfaceNetworkBottlenecks`) powered by `@modelscript/nexus`.
4. **Auditable Deliverables & Reports (`src/reports/`)**
   - Probabilistic P10/P50/P90 forecasts and discounted cash-flow economics (`computeProbabilisticForecastEconomics`).
   - SPE-PRMS / SEC 1P/2P/3P reserves audit reports (`generateSpePrmsReservesAudit`) with SHA-256 + Ed25519 cryptographic provenance.
   - Executive Field Development Plan (`generateFdpReport`) and Value-of-Information Annual Reservoir Management Plan (`generateAnnualRmp`).
