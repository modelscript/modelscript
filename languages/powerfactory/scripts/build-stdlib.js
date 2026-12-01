// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildPowerFactoryCleanroomSchemas } from "../src/catalog/powerfactory-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "powerfactory",
  importMetaUrl: import.meta.url,
  buildSchemas: buildPowerFactoryCleanroomSchemas,
  wasmGetterName: "getPowerFactoryStdLibWasmBytes",
  description: (count) =>
    `Cleanroom DIgSILENT PowerFactory Global Library & DSL standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
