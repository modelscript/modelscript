// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildPowerWorldCleanroomSchemas } from "../src/catalog/powerworld-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "powerworld",
  importMetaUrl: import.meta.url,
  buildSchemas: buildPowerWorldCleanroomSchemas,
  wasmGetterName: "getPowerWorldStdLibWasmBytes",
  description: (count) =>
    `Cleanroom PowerWorld Simulator / IEEE / WECC standard dynamic model library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
