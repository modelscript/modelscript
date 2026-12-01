// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildIgesCleanroomSchemas } from "../src/catalog/iges-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "iges",
  importMetaUrl: import.meta.url,
  buildSchemas: buildIgesCleanroomSchemas,
  description: (count) =>
    `Cleanroom IGES 5.3 CAD entity & unit conversion standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
