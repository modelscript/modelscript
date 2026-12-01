// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAtpCleanroomSchemas } from "../src/catalog/atp-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "atp",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAtpCleanroomSchemas,
  description: (count) =>
    `Cleanroom EMTP-ATP / ATPDraw standard electromagnetic transient component library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
