// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildOneLinerCleanroomSchemas } from "../src/catalog/oneliner-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "oneliner",
  importMetaUrl: import.meta.url,
  buildSchemas: buildOneLinerCleanroomSchemas,
  wasmGetterName: "getOneLinerStdLibWasmBytes",
  description: (count) =>
    `Cleanroom ASPEN OneLiner Relay & Sequence Equipment Library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
