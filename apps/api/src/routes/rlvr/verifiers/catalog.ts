// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR benchmark catalog query helpers.
 */

import * as rlvrCore from "@modelscript/rlvr-core";
import {
  BENCHMARK_FAMILIES,
  listBenchmarkTasks,
  sanitizePublicValue,
  type RlvrBenchmarkFilter,
  type RlvrBenchmarkSplit,
  type RlvrBenchmarkTaskMeta,
  type RlvrDifficultyTier,
} from "@modelscript/rlvr-core";
import type { BenchmarkCatalogQuery } from "./types.js";

export function queryBenchmarkCatalog(query: BenchmarkCatalogQuery): {
  suite: "all" | "v1";
  total: number;
  count: number;
  offset: number;
  limit: number;
  families: typeof BENCHMARK_FAMILIES;
  tasks: RlvrBenchmarkTaskMeta[];
} {
  const filter: RlvrBenchmarkFilter = {};
  if (query.split) filter.split = query.split as RlvrBenchmarkSplit;
  if (query.difficulty) filter.difficulty = query.difficulty as RlvrDifficultyTier;
  if (query.dialect) filter.dialect = query.dialect;
  if (query.family) filter.family = query.family;
  if (query.envId) filter.envId = query.envId;

  const rlvrCoreModule = rlvrCore as unknown as Record<string, unknown>;
  const listTasksFn =
    query.includeAll && typeof rlvrCoreModule["listAllBenchmarkTasks"] === "function"
      ? (rlvrCoreModule["listAllBenchmarkTasks"] as (f?: RlvrBenchmarkFilter) => RlvrBenchmarkTaskMeta[])
      : listBenchmarkTasks;
  const polyglotFamilies =
    query.includeAll && Array.isArray(rlvrCoreModule["POLYGLOT_BENCHMARK_FAMILIES"])
      ? (rlvrCoreModule["POLYGLOT_BENCHMARK_FAMILIES"] as typeof BENCHMARK_FAMILIES)
      : [];
  const families = query.includeAll ? [...BENCHMARK_FAMILIES, ...polyglotFamilies] : [...BENCHMARK_FAMILIES];

  const allFiltered = listTasksFn(filter);
  const limit = query.limit !== undefined ? query.limit : allFiltered.length;
  const paged = allFiltered.slice(query.offset, query.offset + limit);

  return {
    suite: query.includeAll ? "all" : "v1",
    total: allFiltered.length,
    count: paged.length,
    offset: query.offset,
    limit,
    families: sanitizePublicValue(families),
    tasks: sanitizePublicValue(paged),
  };
}
