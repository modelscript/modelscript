# `@modelscript/pdk`

Thin, zero-bloat workspace manifests, bundled offline containers, and streaming provider helpers for open-source Process Design Kits:

- `@modelscript/pdk/sky130` — **SkyWater SKY130A** (130 nm CMOS + OpenRAM SRAM hard macros)
- `@modelscript/pdk/gf180mcu` — **GlobalFoundries GF180MCU D** (180 nm CMOS)
- `@modelscript/pdk/ihp-sg13g2` — **IHP SG13G2** (130 nm BiCMOS)

Instead of bundling 1–5 GB of raw Liberty, LEF, and GDSII foundry libraries into npm or Git, this package ships lightweight manifests, standard-cell mappings, compact `.mspdk` bundles, and mirror endpoints (`S3` + `GitHub Releases`) for lazy HTTP `Range` streaming via `@modelscript/eda/pdk`.

## Usage

```ts
import { runRtlToGdsiiTapeoutWithPdk } from "@modelscript/eda/pdk";
import { createSky130PdkProvider } from "@modelscript/pdk/sky130";

const provider = createSky130PdkProvider(); // Honors MSX_PDK_MIRROR_URL or uses S3 + GitHub Releases
const result = await runRtlToGdsiiTapeoutWithPdk(verilogSource, provider, {
  trackId: "sky130_fd_sc_hd",
  cornerId: "tt_025C_1v80",
});
```
