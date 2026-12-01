// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGCodeCleanroomSchemas } from "../src/catalog/gcode-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gcode",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGCodeCleanroomSchemas,
  wasmGetterName: "getGCodeStdLibWasmBytes",
  description: (count) =>
    `Cleanroom ISO 6983 / RS-274 G-code, canned cycles & cutting-tool preset standard library (${count} schemas, SVG block icons, AssemblyScript WASM runtime)`,
});
