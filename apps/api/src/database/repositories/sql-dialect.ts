// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SQL dialect helpers for dual SQLite / PostgreSQL repository compatibility.
 */

export type SqlDialect = "sqlite" | "postgres";

/**
 * Returns the current-timestamp SQL expression for the target dialect.
 */
export function sqlNow(dialect: SqlDialect): string {
  return dialect === "postgres" ? "NOW()" : "datetime('now')";
}

/**
 * Returns the positional parameter placeholder for the target dialect.
 */
export function sqlParam(dialect: SqlDialect, oneBasedIndex: number): string {
  if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) {
    throw new RangeError(`sqlParam requires a positive integer one-based index (got ${oneBasedIndex})`);
  }
  return dialect === "postgres" ? `$${oneBasedIndex}` : "?";
}

/**
 * Returns the dialect-appropriate boolean binding value (`0`/`1` for SQLite,
 * `false`/`true` for PostgreSQL).
 */
export function sqlBool(dialect: SqlDialect, value: boolean): 0 | 1 | boolean {
  if (dialect === "postgres") {
    return Boolean(value);
  }
  return value ? 1 : 0;
}

/**
 * Builds an `ON CONFLICT (...) DO UPDATE SET ...` (or `DO NOTHING` when
 * `updateCols` is empty) clause compatible with both SQLite and PostgreSQL.
 */
export function sqlUpsertClause(
  _dialect: SqlDialect,
  conflictCols: readonly string[],
  updateCols: readonly string[],
): string {
  if (conflictCols.length === 0) {
    throw new Error("sqlUpsertClause requires at least one conflict column");
  }
  const conflictList = conflictCols.join(", ");
  if (updateCols.length === 0) {
    return `ON CONFLICT (${conflictList}) DO NOTHING`;
  }
  const assignments = updateCols.map((col) => `${col} = excluded.${col}`).join(", ");
  return `ON CONFLICT (${conflictList}) DO UPDATE SET ${assignments}`;
}

/**
 * Rewrites `?` parameter placeholders outside single-quoted string literals
 * (and SQL identifiers/comments) to `$1, $2, ...` when `dialect === "postgres"`.
 * Returns `sql` unchanged for `"sqlite"`.
 */
export function rewritePlaceholders(sql: string, dialect: SqlDialect): string {
  if (dialect === "sqlite") {
    return sql;
  }

  let out = "";
  let paramIndex = 1;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;

    // Single-quoted string literal (with SQL-standard '' escape)
    if (ch === "'") {
      out += ch;
      i++;
      while (i < len) {
        const inner = sql[i]!;
        out += inner;
        i++;
        if (inner === "'") {
          if (i < len && sql[i] === "'") {
            out += "'";
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier (with "" escape)
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        const inner = sql[i]!;
        out += inner;
        i++;
        if (inner === '"') {
          if (i < len && sql[i] === '"') {
            out += '"';
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Single-line comment -- ...
    if (ch === "-" && i + 1 < len && sql[i + 1] === "-") {
      while (i < len && sql[i] !== "\n") {
        out += sql[i];
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && i + 1 < len && sql[i + 1] === "*") {
      out += "/*";
      i += 2;
      while (i < len) {
        if (sql[i] === "*" && i + 1 < len && sql[i + 1] === "/") {
          out += "*/";
          i += 2;
          break;
        }
        out += sql[i];
        i++;
      }
      continue;
    }

    if (ch === "?") {
      out += `$${paramIndex}`;
      paramIndex++;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}
