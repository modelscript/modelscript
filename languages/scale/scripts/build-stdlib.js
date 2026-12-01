// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildScaleCleanroomSchemas } from "../src/catalog/scale-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "scale",
  importMetaUrl: import.meta.url,
  buildSchemas: buildScaleCleanroomSchemas,
  description: (count) =>
    `Cleanroom ORNL SCALE / KENO / ORIGEN standard compositions & nuclide decay chains library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
