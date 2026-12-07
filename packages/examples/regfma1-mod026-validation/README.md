# OpenIPSL REGFM_A1 + Black-Box FMU NERC MOD-026 Validation Pack

Demonstrates an open, reproducible **NERC MOD-026** voltage step-response validation workflow that overlays either:

1. A clean-room **Modelica** Grid-Forming (GFM) inverter equivalent (`models/REGFMA1Light.mo`, modeled after OpenIPSL `REGFMA1LightEncapsulate`), **or**
2. A vendor **black-box DLL wrapped as an FMI 2.0/3.0 FMU** (`--param Mod026StepValidation.fmuPath=path/to/vendor_ibr.fmu`)

against an IEEE C37.111-2013 **COMTRADE** field recording (`data/mod026_field_step.cff`), governed by a **SysML v2** verification contract (`src/system.sysml`).

## Running Headlessly

Validate the open Modelica `REGFMA1Light.mo` equivalent against the COMTRADE field step recording:

```bash
msx sysml-run packages/examples/regfma1-mod026-validation/src/system.sysml
```

Swap in a vendor black-box FMU (e.g., wrapped from an OEM PSCAD DLL) using the exact same MOD-026 contract and export a signed PSI 21 DDP provenance bundle:

```bash
msx sysml-run packages/examples/regfma1-mod026-validation/src/system.sysml \
  --param Mod026StepValidation.fmuPath=data/vendor_ibr.fmu \
  --bundle reports/mod026-evidence.ddp.zip \
  --sign-key path/to/ed25519-pkcs8.pem
```
