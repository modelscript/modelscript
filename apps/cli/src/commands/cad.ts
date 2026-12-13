// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BidirectionalCadSession,
  CadCommandBus,
  classifyCadIrTrack,
  createSdfKernel,
  type Point3Tuple,
} from "@modelscript/cad";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

interface CadCliArgs {
  action: "eval" | "mesh" | "step" | "wgsl" | "drag";
  file: string;
  out?: string | undefined;
  bounds: number;
  depth: number;
  pick?: string | undefined;
  target?: string | undefined;
}

function parseTuple3(raw: string | undefined, flag: string): Point3Tuple {
  if (!raw) throw new Error(`Missing required flag --${flag}=x,y,z.`);
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid 3D point for --${flag}: '${raw}'. Expected 'x,y,z'.`);
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

export const CadKernelCommand: CommandModule<{}, CadCliArgs> = {
  command: "cad <action> <file>",
  describe: "Evaluate, mesh, compile WGSL, export STEP/STL, or 3D-drag parametric CAD scripts",
  builder: (yargs) =>
    yargs
      .positional("action", {
        demandOption: true,
        choices: ["eval", "mesh", "step", "wgsl", "drag"] as const,
        description: "CAD kernel operation to perform",
      })
      .positional("file", {
        demandOption: true,
        type: "string",
        description: "Path to parametric CAD script",
      })
      .option("out", {
        alias: "o",
        type: "string",
        description: "Output file path (STL, STEP, WGSL, or patched script)",
      })
      .option("bounds", {
        type: "number",
        default: 20,
        description: "Half-extent for Dual Contouring extraction [-bounds, bounds]^3",
      })
      .option("depth", {
        type: "number",
        default: 5,
        description: "Octree depth (1..7) for Dual Contouring",
      })
      .option("pick", {
        type: "string",
        description: "Surface pick point 'x,y,z' for 'drag' action",
      })
      .option("target", {
        type: "string",
        description: "Target surface point 'x,y,z' for 'drag' action",
      }),
  handler: async (args) => {
    const absPath = path.resolve(args.file);
    const source = fs.readFileSync(absPath, "utf8");
    const builder = await createSdfKernel();
    const session = new BidirectionalCadSession(builder, source);
    const bus = new CadCommandBus(session);

    switch (args.action) {
      case "eval": {
        const cls = classifyCadIrTrack(session.getIR());
        console.log(
          JSON.stringify(
            {
              file: absPath,
              track: cls.track,
              nonAnalyticFeatures: cls.nonAnalyticFeatures,
              params: session.getParams(),
              features: session.getIR().features.map((f) => f.id),
              nodeCount: builder.nodeCount,
            },
            null,
            2,
          ),
        );
        break;
      }
      case "mesh": {
        const b = args.bounds ?? 20;
        const res = bus.execute({
          id: "cad.export_stl",
          min: [-b, -b, -b],
          max: [b, b, b],
          depth: args.depth ?? 5,
          name: path.basename(absPath, path.extname(absPath)),
        });
        if (res.id !== "cad.export_stl") return;
        const outPath = path.resolve(args.out ?? `${absPath}.stl`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, res.stl.stlText, "utf8");
        console.log(`[CAD] Wrote ${res.stl.stats.triangleCount} triangles to ${outPath}`);
        break;
      }
      case "step": {
        const res = bus.execute({
          id: "cad.export_step",
          productName: path.basename(absPath, path.extname(absPath)),
        });
        if (res.id !== "cad.export_step") return;
        if (!res.step.ok || !res.step.stepText) {
          console.error(
            `[CAD] Cannot export STEP: model uses hybrid_sdf features (${res.step.nonAnalyticFeatures.join(", ")}). Use 'mesh' instead.`,
          );
          process.exitCode = 1;
          return;
        }
        const outPath = path.resolve(args.out ?? `${absPath}.step`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, res.step.stepText, "utf8");
        console.log(`[CAD] Wrote ${res.step.entityCount} STEP entities to ${outPath}`);
        break;
      }
      case "wgsl": {
        const res = bus.execute({ id: "cad.compile_wgsl" });
        if (res.id !== "cad.compile_wgsl") return;
        const outPath = path.resolve(args.out ?? `${absPath}.wgsl`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, res.bundle.raymarchFragmentWgsl, "utf8");
        console.log(`[CAD] Wrote WGSL shader (${res.bundle.nodeCount} nodes) to ${outPath}`);
        break;
      }
      case "drag": {
        const pickPoint = parseTuple3(args.pick, "pick");
        const targetPoint = parseTuple3(args.target, "target");
        const res = bus.execute({ id: "cad.drag_surface", pickPoint, targetPoint });
        if (res.id !== "cad.drag_surface") return;
        if (res.result.applied && args.out) {
          const outPath = path.resolve(args.out);
          fs.writeFileSync(outPath, res.result.updatedSource, "utf8");
        }
        console.log(JSON.stringify(res.result, null, 2));
        break;
      }
    }
  },
};
