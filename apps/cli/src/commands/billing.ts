// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArgumentsCamelCase, Argv, CommandModule } from "yargs";
import type { ApiPaths } from "../generated/api-types.js";
import { ApiError, apiRequest, normalizeApiUrl } from "../util/api-client.js";

type BillingAction = "wallet" | "usage" | "transactions" | "summary";

interface BillingArgs {
  action?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  apiUrl?: string | undefined;
  json?: boolean | undefined;
}

type BillingSummaryResponse = ApiPaths["/api/v1/billing/summary"]["get"]["responses"][200];

function handleCommandError(err: unknown): void {
  if (err instanceof ApiError) {
    const codePart = err.code ? ` [${err.code}]` : "";
    console.error(`Error (${err.status}${codePart}): ${err.message}`);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exitCode = 1;
}

function printSummary(data: BillingSummaryResponse, heading: string): void {
  console.log(`\n${heading}:`);
  console.log(`  Tier:                ${data.activeTier} (${data.subscriptionStatus})`);
  if (data.billingCycle) {
    console.log(`  Billing Cycle:       ${data.billingCycle}`);
  }
  console.log(`  Credit Balance:      ${data.creditBalance}`);
  console.log(`  Total Spent:         ${data.totalSpent}`);
  console.log(`  Total Jobs:          ${data.totalJobs}`);
  console.log(`  CPU Core-Hours:      ${data.wallet.total_cpu_core_hours}`);
  console.log(`  GPU Hours:           ${data.wallet.total_gpu_hours}`);

  const profileEntries = Object.entries(data.profileUsage ?? {});
  if (profileEntries.length > 0) {
    console.log("\n  Usage by Profile:");
    for (const [profile, stats] of profileEntries) {
      console.log(
        `    - ${profile}: ${stats.jobsCount} jobs, ${stats.costCredits} credits, ${stats.cpuSeconds.toFixed(1)}s CPU`,
      );
    }
  }
  console.log("");
}

export const BillingCommand: CommandModule<Record<string, unknown>, BillingArgs> = {
  command: "billing <action>",
  describe: "Inspect billing wallet, compute usage, transactions, and subscription summary",
  builder: (y: Argv) => {
    return y
      .positional("action", {
        type: "string",
        describe: "Action to perform: wallet | usage | transactions | summary",
        choices: ["wallet", "usage", "transactions", "summary"] as const,
      })
      .option("limit", {
        type: "number",
        describe: "Maximum number of transactions to fetch (for transactions)",
      })
      .option("offset", {
        type: "number",
        describe: "Pagination offset (for transactions)",
      })
      .option("api-url", {
        type: "string",
        describe: "ModelScript API server URL",
      })
      .option("json", {
        type: "boolean",
        describe: "Output result as JSON",
        default: false,
      });
  },
  handler: async (args: ArgumentsCamelCase<BillingArgs>) => {
    const action = (args.action ?? "").toLowerCase() as BillingAction;
    const apiUrl = normalizeApiUrl(args.apiUrl);
    const asJson = Boolean(args.json);

    try {
      if (action === "wallet") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/billing/wallet");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log("\nBilling Wallet:");
        console.log(`  Credit Balance:      ${data.creditBalance}`);
        console.log(`  Total Spent:         ${data.totalSpent}`);
        console.log(`  Jobs Dispatched:     ${data.totalJobs}`);
        console.log(`  CPU Core-Hours:      ${data.total_cpu_core_hours}`);
        console.log(`  GPU Hours:           ${data.total_gpu_hours}`);
        console.log(`  Tier:                ${data.activeTier} (${data.subscriptionStatus})`);
        if (data.billingCycle) {
          console.log(`  Billing Cycle:       ${data.billingCycle}`);
        }
        console.log("");
        return;
      }

      if (action === "transactions") {
        const query: NonNullable<ApiPaths["/api/v1/billing/transactions"]["get"]["query"]> = {};
        if (args.limit !== undefined) query.limit = String(args.limit);
        if (args.offset !== undefined) query.offset = String(args.offset);
        const data = await apiRequest(apiUrl, "get", "/api/v1/billing/transactions", {
          query: Object.keys(query).length > 0 ? query : undefined,
        });
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const txs = data.transactions ?? [];
        if (txs.length === 0) {
          console.log("No billing transactions found.");
          return;
        }
        console.log(`\nBilling Transactions (${data.count} of ${data.total}):\n`);
        console.log("ID".padEnd(8) + "TYPE".padEnd(16) + "AMOUNT".padEnd(12) + "BALANCE".padEnd(12) + "DESCRIPTION");
        console.log("-".repeat(78));
        for (const tx of txs) {
          const id = String(tx.id).padEnd(8);
          const type = (tx.transaction_type ?? tx.type).slice(0, 14).padEnd(16);
          const amount = String(tx.amount).padEnd(12);
          const balance = String(tx.balance_after).padEnd(12);
          console.log(`${id}${type}${amount}${balance}${tx.description}`);
        }
        console.log("");
        return;
      }

      if (action === "usage") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/billing/usage");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printSummary(data, "Billing Usage");
        return;
      }

      if (action === "summary") {
        const data = await apiRequest(apiUrl, "get", "/api/v1/billing/summary");
        if (asJson) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        printSummary(data, "Billing Summary");
        return;
      }

      console.error(`Error: Unknown billing action '${String(args.action)}'.`);
      process.exitCode = 1;
    } catch (err: unknown) {
      handleCommandError(err);
    }
  },
};
