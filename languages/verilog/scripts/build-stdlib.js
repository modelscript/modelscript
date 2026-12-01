// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildVerilogCleanroomSchemas } from "../src/catalog/verilog-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "verilog",
  importMetaUrl: import.meta.url,
  buildSchemas: buildVerilogCleanroomSchemas,
  description: (count) =>
    `Cleanroom IEEE 1364 Verilog gate primitives and RTL standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
