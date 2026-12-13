// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseClaimStoreJsonLd,
  serializeClaimStoreJsonLd,
  upsertClaimRecords,
  type ClaimRecord,
} from "@modelscript/ontology";
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { writeFileAtomicSync } from "../util/claim-store-io.js";
import { CliError } from "../util/cli-error.js";

interface VendorJobSpec {
  name: string;
  command: string;
  metricsJson: string;
  store?: string;
}

interface VendorJobArgs {
  spec: string;
  apply: boolean;
  json: boolean;
}

function evaluateMetricAgainstClaim(
  rec: ClaimRecord,
  observed: number,
): { status: "pass" | "conflict"; summary?: string } {
  const op = rec.claim.operator;
  const target = typeof rec.claim.value === "number" ? rec.claim.value : undefined;
  if (!op || target === undefined) return { status: "pass" };
  if (op === "<=" && observed > target)
    return { status: "conflict", summary: `Vendor job metric ${observed} exceeds ${target}` };
  if (op === "<" && observed >= target)
    return { status: "conflict", summary: `Vendor job metric ${observed} >= ${target}` };
  if (op === ">=" && observed < target)
    return { status: "conflict", summary: `Vendor job metric ${observed} < ${target}` };
  if (op === ">" && observed <= target)
    return { status: "conflict", summary: `Vendor job metric ${observed} <= ${target}` };
  if (op === "in" && rec.claim.valueMax !== undefined && (observed < target || observed > rec.claim.valueMax)) {
    return { status: "conflict", summary: `Vendor job metric ${observed} outside [${target}, ${rec.claim.valueMax}]` };
  }
  return { status: "pass" };
}

export const VendorJob: CommandModule<{}, VendorJobArgs> = {
  command: "vendor-job <spec>",
  describe:
    "Execute an external vendor-tool job (Ansys, CATIA, MATLAB, etc.) and ingest output metrics into the BFO/IOF claim store",
  builder: (yargs) => {
    return yargs
      .positional("spec", {
        demandOption: true,
        description: "Path to vendor job JSON spec ({ name, command, metricsJson, store? })",
        type: "string",
      })
      .option("apply", {
        description: "Update .modelscript/claims.jsonld with verified vendor-job metrics",
        type: "boolean",
        default: false,
      })
      .option("json", {
        description: "Emit machine-readable JSON",
        type: "boolean",
        default: false,
      }) as unknown as Argv<VendorJobArgs>;
  },
  handler: async (args) => {
    const specPath = path.resolve(process.cwd(), args.spec);
    if (!fs.existsSync(specPath)) {
      throw new CliError(`Vendor job spec not found: ${specPath}`, { exitCode: 1, code: "FILE_NOT_FOUND" });
    }

    const spec = JSON.parse(fs.readFileSync(specPath, "utf-8")) as VendorJobSpec;
    if (!spec.command || !spec.metricsJson) {
      throw new CliError("Vendor job spec must declare 'command' and 'metricsJson'.", {
        exitCode: 1,
        code: "INVALID_VENDOR_JOB_SPEC",
      });
    }

    execSync(spec.command, { cwd: path.dirname(specPath), stdio: args.json ? "ignore" : "inherit" });

    const metricsPath = path.resolve(path.dirname(specPath), spec.metricsJson);
    if (!fs.existsSync(metricsPath)) {
      throw new CliError(`Expected vendor metrics output not found: ${metricsPath}`, {
        exitCode: 1,
        code: "METRICS_NOT_FOUND",
      });
    }

    const rawMetrics = fs.readFileSync(metricsPath);
    const metricsHash = crypto.createHash("sha256").update(rawMetrics).digest("hex");
    const metrics = JSON.parse(rawMetrics.toString("utf-8")) as Record<string, number>;

    const storePath = path.resolve(process.cwd(), spec.store ?? ".modelscript/claims.jsonld");
    const updatedClaims: ClaimRecord[] = [];
    if (fs.existsSync(storePath)) {
      const store = parseClaimStoreJsonLd(fs.readFileSync(storePath, "utf-8"));
      const now = new Date().toISOString();
      for (const rec of store.claims) {
        const key = rec.target?.symbolName ?? rec.claim.subjectHint;
        const val = metrics[key];
        if (typeof val !== "number") continue;
        const check = evaluateMetricAgainstClaim(rec, val);
        updatedClaims.push({
          ...rec,
          verification: {
            ...rec.verification,
            status: check.status,
            observedValue: val,
            lastCheckedHash: metricsHash,
            lastCheckedAt: now,
            ...(check.summary ? { conflictSummary: check.summary } : {}),
          },
        });
      }
      if (args.apply && updatedClaims.length > 0) {
        const next = upsertClaimRecords(store, updatedClaims, now);
        writeFileAtomicSync(storePath, serializeClaimStoreJsonLd(next));
      }
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            job: spec.name,
            metricsHash,
            metricCount: Object.keys(metrics).length,
            evaluatedClaims: updatedClaims.length,
            applied: args.apply,
            claims: updatedClaims,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(
      `\n✓ Vendor job '${spec.name}' completed (${Object.keys(metrics).length} metrics, sha256:${metricsHash.slice(0, 8)}, ${updatedClaims.length} claim(s) evaluated)\n`,
    );
  },
};
