// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildMagicDrawCleanroomSchemas } from "../src/catalog/magicdraw-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "magicdraw",
  importMetaUrl: import.meta.url,
  buildSchemas: buildMagicDrawCleanroomSchemas,
  wasmGetterName: "getMagicDrawStdLibWasmBytes",
  description: (count) =>
    `Cleanroom MagicDraw / Cameo Systems Modeler standard library (${count} schemas, OMG SysML 1.6 / QUDV / SI ValueTypes, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
