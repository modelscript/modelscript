<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# `@modelscript/scada`

Dual-Mode Electric Verified Cognitive SCADA core for ModelScript (both brownfield **Cognitive SCADA Sidecar** via OPC UA / Sparkplug B and standalone **Native Electric SCADA**).

## Modules

- **`@modelscript/scada/uns`** — Persistent ISA-95 Electric UNS (`ElectricTagEngine`), VQT semantics, deadbanding, WAL `StoreAndForwardBuffer`, and OPC UA NodeSet2 / Ignition UDT / Sparkplug B DBIRTH exporters.
- **`@modelscript/scada/compiler`** — Zero-Touch Electric Auto-SCADA Compiler (`compileElectricScada`) ingesting IEC 61850 `.scd`/`.cid`, IEEE 1815 DNP3 profiles, and grid topology to emit UNS tags, ISA-101 SLDs (`@modelscript/diagram`), and DAE bindings.
- **`@modelscript/scada/shield`** — 4-stage Formal Supervisory Safety Shield (`ElectricSafetyShield`): Kirchhoff/PMU FDI detection, substation interlock prover, `PowerGridTheoryOracle` + N-1 contingency + CBF safe setpoint projection, and Ed25519 `SupervisoryCommandToken` minting.
- **`@modelscript/scada/alarms`** — ISA-18.2 alarm lifecycle state machine, Signal Temporal Logic (`StlMonitor`) predictive alarming, and topological causal alarm flood collapse.
- **`@modelscript/scada/copilot`** — Air-gapped Dynamic-m Relational Zonotope Copilot (`ElectricZonotopeCopilot`), sandboxed `PreVerifiedSwitchingCard`, `ElectricDermsRlvrEnv`, and sub-millisecond HMI what-if surrogates.
- **`@modelscript/scada/drivers`** — Pluggable `ScadaDriver` SPI with offline Ed25519 token verification for OPC UA, Sparkplug B, DNP3, IEC 104, IEC 61850, and IEEE C37.118.
