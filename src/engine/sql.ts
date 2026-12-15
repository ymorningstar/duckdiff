export type RowStatus = "added" | "removed" | "changed";

export const PRESENCE_COLUMN = "__duckdiff_present";
export const STATUS_COLUMN = "__status";

export interface DiffRequest {
  leftTable: string;
  rightTable: string;
  keyColumns: readonly string[];
  compareColumns: readonly string[];
}

export interface SchemaPlan {
  commonColumns: string[];
  leftOnly: string[];
  rightOnly: string[];
  keyColumns: string[];
  compareColumns: string[];
}

export function quoteIdentifier(name: string): string {
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error("Column and table names must be non-empty strings.");
  }
  if (name.includes("\u0000")) {
    throw new Error("Names may not contain NUL bytes.");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function requireUniqueNonEmpty(
  values: readonly string[],
  label: string,
  allowEmpty = false,
): void {
  if (values.length === 0 && !allowEmpty) {
    throw new Error(`${label} must contain at least one column.`);
  }
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${label} contains an empty column name.`);
    }
    if (value === PRESENCE_COLUMN || value === STATUS_COLUMN) {
      throw new Error(`"${value}" is reserved by duckdiff.`);
    }
    if (seen.has(value)) {
      throw new Error(`${label} contains "${value}" more than once.`);
    }
    seen.add(value);
  }
}

export function planComparison(
  leftColumns: readonly string[],
  rightColumns: readonly string[],
  requestedKeys: readonly string[],
): SchemaPlan {
  for (const [side, columns] of [["left", leftColumns], ["right", rightColumns]] as const) {
    const seen = new Set<string>();
    for (const column of columns) {
      if (typeof column !== "string" || column.trim() === "") {
        throw new Error(`The ${side} snapshot has an unnamed column.`);
      }
      if (column === PRESENCE_COLUMN || column === STATUS_COLUMN) {
        throw new Error(`"${column}" is reserved by duckdiff.`);
      }
      if (seen.has(column)) {
        throw new Error(`The ${side} snapshot repeats column "${column}".`);
      }
      seen.add(column);
    }
  }
  if (requestedKeys.length === 0) {
    throw new Error("Choose at least one key column.");
  }
  const leftSet = new Set(leftColumns);
  const rightSet = new Set(rightColumns);
  const commonColumns = leftColumns.filter((column) => rightSet.has(column));
  const leftOnly = leftColumns.filter((column) => !rightSet.has(column));
  const rightOnly = rightColumns.filter((column) => !leftSet.has(column));
  const keyColumns = [...requestedKeys];
  requireUniqueNonEmpty(keyColumns, "Key columns");
  for (const key of keyColumns) {
    if (!leftSet.has(key)) {
      throw new Error(`Key column "${key}" is missing from the left snapshot.`);
    }
    if (!rightSet.has(key)) {
      throw new Error(`Key column "${key}" is missing from the right snapshot.`);
    }
  }
  const keySet = new Set(keyColumns);
  const compareColumns = commonColumns.filter((column) => !keySet.has(column));
  return {
    commonColumns,
    leftOnly,
    rightOnly,
    keyColumns,
    compareColumns,
  };
}

export function suggestKeyColumns(commonColumns: readonly string[]): string[] {
  const candidates = ["sku", "id", "key", "code", "email", "order_id", "product_id", "account_id"];
  const lowered = commonColumns.map((column) => column.toLowerCase());
  for (const candidate of candidates) {
    const index = lowered.indexOf(candidate);
    if (index >= 0) {
      return [commonColumns[index]!];
    }
  }
  return commonColumns.length > 0 ? [commonColumns[0]!] : [];
}

export function buildDiffSql(request: DiffRequest): string {
  const left = quoteIdentifier(request.leftTable);
  const right = quoteIdentifier(request.rightTable);
  requireUniqueNonEmpty(request.keyColumns, "Key columns");
  requireUniqueNonEmpty(request.compareColumns, "Compare columns", true);
  const keySet = new Set(request.keyColumns);
  for (const column of request.compareColumns) {
    if (keySet.has(column)) {
      throw new Error(`"${column}" cannot be both a key and a compared column.`);
    }
  }

  const keys = request.keyColumns.map(quoteIdentifier);
  const compares = request.compareColumns.map(quoteIdentifier);
  const presence = quoteIdentifier(PRESENCE_COLUMN);
  const status = quoteIdentifier(STATUS_COLUMN);

  const keyUnion = [...keys.map((key) => `SELECT ${key} FROM l`), ...keys.map((key) => `SELECT ${key} FROM r`)]
    .join("\n      UNION\n      ");
  const leftJoin = keys.map((key) => `l.${key} IS NOT DISTINCT FROM k.${key}`).join("\n      AND ");
  const rightJoin = keys.map((key) => `r.${key} IS NOT DISTINCT FROM k.${key}`).join("\n      AND ");

  const keyProjection = keys.map((key) => `COALESCE(l.${key}, r.${key}) AS ${key}`);
  const compareProjection = request.compareColumns.flatMap((column, index) => [
    `l.${compares[index]!} AS ${quoteIdentifier(`${column}__left`)}`,
    `r.${compares[index]!} AS ${quoteIdentifier(`${column}__right`)}`,
  ]);
  const changedCondition = compares
    .map((column) => `l.${column} IS DISTINCT FROM r.${column}`)
    .join("\n        OR ");
  const changedClause = changedCondition ? `\n      OR ${changedCondition}` : "";

  return [
    "WITH l AS (",
    `  SELECT *, 1 AS ${presence} FROM ${left}`,
    "), r AS (",
    `  SELECT *, 1 AS ${presence} FROM ${right}`,
    `), k AS (\n      ${keyUnion}\n    )`,
    "SELECT",
    "  CASE",
    `    WHEN l.${presence} IS NULL THEN 'added'`,
    `    WHEN r.${presence} IS NULL THEN 'removed'`,
    "    ELSE 'changed'",
    `  END AS ${status},`,
    `  ${[...keyProjection, ...compareProjection].join(",\n  ")}`,
    "FROM k",
    `LEFT JOIN l ON ${leftJoin}`,
    `LEFT JOIN r ON ${rightJoin}`,
    `WHERE l.${presence} IS NULL\n      OR r.${presence} IS NULL${changedClause}`,
    `ORDER BY ${keys.join(", ")}`,
  ].join("\n");
}

export function buildDuplicateKeySql(table: string, keyColumns: readonly string[]): string {
  requireUniqueNonEmpty(keyColumns, "Key columns");
  const keys = keyColumns.map(quoteIdentifier).join(", ");
  return [
    `SELECT ${keys}, COUNT(*) AS copies`,
    `FROM ${quoteIdentifier(table)}`,
    `GROUP BY ${keys}`,
    "HAVING COUNT(*) > 1",
    `ORDER BY ${keys}`,
  ].join("\n");
}

export function buildNullKeySql(table: string, keyColumns: readonly string[]): string {
  requireUniqueNonEmpty(keyColumns, "Key columns");
  const nullTest = keyColumns.map((key) => `${quoteIdentifier(key)} IS NULL`).join(" OR ");
  return `SELECT COUNT(*) AS null_keys FROM ${quoteIdentifier(table)} WHERE ${nullTest}`;
}

export function buildNullStatsSql(table: string, columns: readonly string[]): string {
  requireUniqueNonEmpty(columns, "Columns");
  const selects = columns.map(
    (column, index) =>
      `COUNT(*) FILTER (WHERE ${quoteIdentifier(column)} IS NULL) AS ${quoteIdentifier(`null_${index}`)}`,
  );
  return `SELECT COUNT(*) AS total, ${selects.join(", ")} FROM ${quoteIdentifier(table)}`;
}

export function buildSampleSql(
  table: string,
  column: string,
  size = 20_000,
  seed = 7,
): string {
  const name = quoteIdentifier(column);
  const rows = Math.max(1, Math.floor(size));
  return [
    `SELECT ${name} AS value FROM (`,
    `  SELECT ${name} FROM ${quoteIdentifier(table)} WHERE ${name} IS NOT NULL`,
    `) USING SAMPLE ${rows} ROWS (reservoir, ${Math.floor(seed)})`,
  ].join("\n");
}

export interface RepairCounts {
  added: number;
  removed: number;
  changed: number;
}

/**
 * Repair script that makes `right_snapshot` agree with `left_snapshot` on the chosen
 * keys. Values are never inlined; every change is expressed as a key join, so the file
 * stays small, reviewable, and independent of the data values.
 */
export function buildRepairSql(
  keyColumns: readonly string[],
  compareColumns: readonly string[],
  counts: RepairCounts,
): string {
  requireUniqueNonEmpty(keyColumns, "Key columns");
  requireUniqueNonEmpty(compareColumns, "Compare columns", true);
  const keySet = new Set(keyColumns);
  for (const column of compareColumns) {
    if (keySet.has(column)) {
      throw new Error(`"${column}" cannot be both a key and a compared column.`);
    }
  }
  for (const [label, value] of Object.entries(counts)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Repair count "${label}" must be a non-negative integer.`);
    }
  }
  const keys = keyColumns.map(quoteIdentifier);
  const keyMatch = (leftAlias: string, rightAlias: string): string =>
    keys.map((key) => `${leftAlias}.${key} IS NOT DISTINCT FROM ${rightAlias}.${key}`).join("\n      AND ");
  const lines: string[] = [
    "-- duckdiff repair script",
    "-- Target tables are named left_snapshot and right_snapshot; rename them to your",
    "-- real tables before running. Every statement joins on the selected keys, so no",
    "-- data values are inlined and NULL keys compare as equal.",
    `-- Expected effect: ${counts.changed} changed rows updated, ${counts.removed} rows inserted, ${counts.added} rows deleted.`,
    "",
    "BEGIN TRANSACTION;",
  ];
  if (counts.changed > 0 && compareColumns.length > 0) {
    const assignments = compareColumns
      .map((column) => `${quoteIdentifier(column)} = l.${quoteIdentifier(column)}`)
      .join(",\n    ");
    const changedCondition = compareColumns
      .map((column) => `l.${quoteIdentifier(column)} IS DISTINCT FROM r.${quoteIdentifier(column)}`)
      .join("\n    OR ");
    lines.push(
      "",
      `-- ${counts.changed} changed row(s): copy every compared column from the left side.`,
      "UPDATE right_snapshot AS r",
      `SET ${assignments}`,
      "FROM left_snapshot AS l",
      `WHERE ${keyMatch("l", "r")}`,
      `  AND (${changedCondition});`,
    );
  }
  if (counts.removed > 0) {
    lines.push(
      "",
      `-- ${counts.removed} row(s) exist only on the left: insert them into the right side.`,
      "-- The column order must match; adapt the SELECT list if the schemas drifted.",
      "INSERT INTO right_snapshot",
      "SELECT l.* FROM left_snapshot AS l",
      "WHERE NOT EXISTS (",
      "  SELECT 1 FROM right_snapshot AS r",
      `  WHERE ${keyMatch("l", "r")}`,
      ");",
    );
  }
  if (counts.added > 0) {
    lines.push(
      "",
      `-- ${counts.added} row(s) exist only on the right: delete them to match the left.`,
      "DELETE FROM right_snapshot AS r",
      "WHERE NOT EXISTS (",
      "  SELECT 1 FROM left_snapshot AS l",
      `  WHERE ${keyMatch("l", "r")}`,
      ");",
    );
  }
  lines.push("", "COMMIT;", "");
  return lines.join("\n");
}

export interface KeyAudit {
  duplicates: number;
  nullKeys: number;
}

export interface DiffSummary {
  added: number;
  removed: number;
  changed: number;
  total: number;
}

export function summarizeRows(rows: readonly Record<string, unknown>[]): DiffSummary {
  const summary: DiffSummary = { added: 0, removed: 0, changed: 0, total: rows.length };
  for (const row of rows) {
    const status = row[STATUS_COLUMN];
    if (status === "added") summary.added += 1;
    else if (status === "removed") summary.removed += 1;
    else if (status === "changed") summary.changed += 1;
  }
  return summary;
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
