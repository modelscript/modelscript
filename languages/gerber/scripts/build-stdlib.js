// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGerberCleanroomSchemas } from "../src/catalog/gerber-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gerber",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGerberCleanroomSchemas,
  description: (count) =>
    `Cleanroom Gerber RS-274X aperture primitives & IPC-2221 DFM standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
