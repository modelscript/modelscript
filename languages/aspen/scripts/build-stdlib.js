// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAspenCleanroomSchemas } from "../src/catalog/aspen-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "aspen",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAspenCleanroomSchemas,
  description: (count) =>
    `Cleanroom Aspen Plus / HYSYS standard library (${count} unit operation, property method, and NIST pure component schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
