// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildNmea0183CleanroomSchemas } from "../src/catalog/nmea0183-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "nmea0183",
  importMetaUrl: import.meta.url,
  buildSchemas: buildNmea0183CleanroomSchemas,
  description: (count) =>
    `Cleanroom NMEA 0183 marine & GNSS telemetry standard library (${count} sentence schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
