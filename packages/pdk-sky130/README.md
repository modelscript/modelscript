<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# `@modelscript/pdk-sky130`

Thin, zero-bloat workspace manifest and streaming provider helper for the open-source **SkyWater SKY130A** Process Design Kit (`Apache-2.0`).

Instead of bundling 1–5 GB of raw Liberty, LEF, and GDSII foundry libraries into npm or Git, this package ships only the lightweight `SKY130_PDK_MANIFEST` metadata, standard-cell mapping, layer stack, and mirror endpoints (`S3` + `GitHub Releases`). When invoked via ModelScript Studio (`EdaTapeoutPanel`) or `msx tapeout --pdk sky130A`, `@modelscript/eda/pdk` lazily streams only the needed cell byte ranges (`.mslef`, `.mslib`, `.msgds`) over HTTP `Range` requests into persistent OPFS or disk cache.

## Usage

```ts
import { runRtlToGdsiiTapeoutWithPdk } from "@modelscript/eda/pdk";
import { createSky130PdkProvider } from "@modelscript/pdk-sky130";

const provider = createSky130PdkProvider(); // Honors MSX_PDK_MIRROR_URL or uses S3 + GitHub Releases
const result = await runRtlToGdsiiTapeoutWithPdk(verilogSource, provider, {
  trackId: "sky130_fd_sc_hd",
  cornerId: "tt_025C_1v80",
});
```
