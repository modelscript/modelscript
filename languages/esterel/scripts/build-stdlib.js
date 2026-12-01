// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEsterelCleanroomSchemas } from "../src/catalog/esterel-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "esterel",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEsterelCleanroomSchemas,
  description: (count) =>
    `Cleanroom Esterel synchronous reactive standard library (${count} canonical patterns, SVG block icons, AssemblyScript WASM runtime)`,
});
