// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regenerates all cleanroom IEEE 315 / IEC 60617 SVG icons in `assets/pscad-master-lib/src/diagrams.json`
 * from `assets/pscad-master-lib/src/symbols.json` using `generateCleanroomSvgIcon()`.
 *
 * Usage:
 *   pnpm --filter @modelscript/pscad run sync:icons
 */

import type { DiagramComponentSpec, LibrarySymbolStub } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  generateCleanroomSvgIcon,
  PSCAD_ICON_MANIFEST,
  type CleanroomPortSpec,
} from "../assets/pscad-master-lib/src/icons/primitives.js";

const pscadDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const masterLibSrc = path.join(pscadDir, "assets", "pscad-master-lib", "src");
const symbolsPath = path.join(masterLibSrc, "symbols.json");
const diagramsPath = path.join(masterLibSrc, "diagrams.json");

const symbols = JSON.parse(fs.readFileSync(symbolsPath, "utf-8")) as LibrarySymbolStub[];
const diagrams = JSON.parse(fs.readFileSync(diagramsPath, "utf-8")) as DiagramComponentSpec[];

const symbolByShort = new Map<string, LibrarySymbolStub>();
for (const sym of symbols) {
  symbolByShort.set(sym.name.toLowerCase(), sym);
}

const missingManifestKeys: string[] = [];
for (const sym of symbols) {
  const key = sym.name.toLowerCase();
  if (!PSCAD_ICON_MANIFEST[key]) {
    missingManifestKeys.push(sym.name);
  }
}

if (missingManifestKeys.length > 0) {
  console.error(
    `Error: ${missingManifestKeys.length} symbols missing from PSCAD_ICON_MANIFEST: ${missingManifestKeys.join(", ")}`,
  );
  process.exit(1);
}

const updatedDiagrams: DiagramComponentSpec[] = diagrams.map((diag) => {
  const shortName = diag.namePath.includes(":") ? diag.namePath.split(":").pop()! : diag.namePath;
  const sym = symbolByShort.get(shortName.toLowerCase());
  const meta = sym?.metadata as Record<string, unknown> | undefined;
  const domain = ((meta?.["domain"] as string | undefined) ?? diag.domain ?? "electrical") as
    "electrical" | "control" | "meter" | "bus";
  const category = (meta?.["category"] as string | undefined) ?? diag.category ?? "CSMF Control Blocks";
  const group = meta?.["group"] as string | undefined;
  const isModule = Boolean(meta?.["isModule"]);

  const ports: CleanroomPortSpec[] = (diag.ports ?? []).map((p) => ({
    name: p.name,
    kind: p.kind === "signal" ? "signal" : "electrical",
    side: p.side,
    dx: p.dx,
    dy: p.dy,
  }));

  const svg = generateCleanroomSvgIcon({
    name: sym?.name ?? shortName,
    label: diag.label ?? sym?.name ?? shortName,
    category,
    domain,
    group,
    isModule,
    width: diag.width,
    height: diag.height,
    ports,
  });

  return {
    ...diag,
    svg,
  };
});

fs.writeFileSync(diagramsPath, JSON.stringify(updatedDiagrams, null, 2) + "\n", "utf-8");
console.log(
  `Regenerated ${updatedDiagrams.length} cleanroom SVG icons in ${path.relative(pscadDir, diagramsPath)} (${Object.keys(PSCAD_ICON_MANIFEST).length} manifest recipes).`,
);
