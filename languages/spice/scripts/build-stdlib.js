// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSpiceCleanroomSchemas } from "../src/catalog/spice-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "spice",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSpiceCleanroomSchemas,
  description: (count) =>
    `Cleanroom SPICE / LTspice / PSpice standard semiconductor & behavioral primitive library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
