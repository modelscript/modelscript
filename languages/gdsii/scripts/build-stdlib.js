// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGdsiiCleanroomSchemas } from "../src/catalog/gdsii-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gdsii",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGdsiiCleanroomSchemas,
  description: (count) =>
    `Cleanroom GDSII CMOS foundry layer-map presets & standard cells (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
