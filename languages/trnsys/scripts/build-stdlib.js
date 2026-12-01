// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildTrnsysCleanroomSchemas } from "../src/catalog/trnsys-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "trnsys",
  importMetaUrl: import.meta.url,
  buildSchemas: buildTrnsysCleanroomSchemas,
  description: (count) =>
    `Cleanroom TRNSYS transient thermal/solar standard library (${count} Types, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
