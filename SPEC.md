# SPEC — duckdiff

**Diff two CSV snapshots entirely in the browser with DuckDB-WASM, React, and TypeScript.**

## Problem

Comparing two exports of the same table should not require uploading supplier prices, customer
cohorts, or inventory snapshots to a SaaS diff tool. Spreadsheet comparison also breaks down:
it cannot express "join on these two keys, treat NULL as equal, and tell me which columns
changed" without formulas that differ per dataset.

duckdiff runs a real analytical database in a Web Worker, in the tab:

1. both CSVs are registered as virtual files in DuckDB-WASM;
2. views `left` and `right` are created with `read_csv_auto`;
3. a generated SQL query performs a null-safe full outer join on the chosen key columns;
4. the UI renders added, removed, and changed rows with before/after values;
5. the same rows export to CSV, and the SQL is visible for audit.

## Keys and comparison

- Key columns must exist in both snapshots, be non-empty, unique, and contain at least one column.
- Compared columns are the intersection of both schemas minus the key columns.
- Matching uses `IS NOT DISTINCT FROM` so NULL keys compare equal to NULL keys.
- Change detection uses `IS DISTINCT FROM` per compared column, so a NULL to value transition
  counts as a change.
- Presence is tracked with a sentinel column added inside each CTE, not by testing keys for NULL.
- Identifiers are quoted with doubled quotes; names containing NUL are rejected. The generated
  SQL never concatenates unquoted user input.
- Result rows carry `__status` (`added`, `removed`, `changed`), coalesced key values, and
  `<column>__left` / `<column>__right` values.
- Before showing results the engine audits both sides: duplicate key groups (copies > 1)
  and rows where any key part is NULL. These counts are surfaced in the UI because they
  change how the join should be read.

Duplicate keys are not deduplicated: a key appearing twice on one side produces a join
multiplicity. This is documented as a limitation rather than hidden.

CSV input is capped at 64 MB per file; larger files are rejected before DuckDB reads
them. When a snapshot is replaced, its previous virtual file is dropped after the new
view succeeds so repeated uploads do not accumulate WASM filesystem buffers.

## Engine

`@duckdb/duckdb-wasm` is instantiated with the locally bundled MVP WASM module and browser
worker (no CDN at runtime). CSV registration uses an incrementing virtual filename and
`CREATE OR REPLACE VIEW`, so replacing a file never requires a page reload. Arrow results are
converted to plain rows; BigInt values outside the safe integer range become strings.

## UI

- Two drop zones (click or drag) for CSVs; each shows filename, row count, and columns.
- Shared-column chips select the key; a suggestion prefers `sku`, `id`, `key`, `code`, `email`,
  then the first shared column.
- Summary counts for added/removed/changed, a scrollable table with status pills, changed-cell
  highlighting, the generated SQL in a disclosure with a copy button, and CSV export.
- Type-drift warnings compare DuckDB's inferred types for shared columns.
- Timing lines report how long a snapshot parse and a diff (including audits) took.
- A built-in two-week supplier catalog sample exercises the whole path; `?demo=1` loads it.

## Non-goals

- No cloud storage, accounts, or telemetry.
- No CSV dialect editor in v0.1; DuckDB's sniffer decides delimiter/quoting.
- No duplicate-key validation before the join.
- No Excel/Parquet inputs yet; CSV only.
- No server-side rendering; the app is a static bundle.
