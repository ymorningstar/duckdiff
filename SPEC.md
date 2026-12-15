# SPEC — duckdiff

**Diff two CSV or Parquet snapshots, measure distribution drift, and generate a repair
script entirely in the browser with DuckDB-WASM, React, and TypeScript.**

## Problem

Comparing two exports of the same table should not require uploading supplier prices, customer
cohorts, or inventory snapshots to a SaaS diff tool. Spreadsheet comparison also breaks down:
it cannot express "join on these two keys, treat NULL as equal, and tell me which columns
changed" without formulas that differ per dataset.

duckdiff runs a real analytical database in a Web Worker, in the tab:

1. both snapshots are registered as virtual files in DuckDB-WASM (text for CSV, binary
   buffers for Parquet);
2. views `left` and `right` are created with `read_csv_auto` or `read_parquet`;
3. a generated SQL query performs a null-safe full outer join on the chosen key columns;
4. the UI renders added, removed, and changed rows with before/after values;
5. the same rows export to CSV, and the SQL is visible for audit;
6. per-column drift (PSI, KS, null delta) is measured from reservoir samples and full
   null counts, with an explicit verdict;
7. a key-joined `repair.sql` can be downloaded for review.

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

Snapshot input is capped at 64 MB per file; larger files are rejected before DuckDB
reads them. When a snapshot is replaced, its previous virtual file is dropped after the
new view succeeds so repeated uploads do not accumulate WASM filesystem buffers.

Formats:

- CSV is registered as text and read with `read_csv_auto` (header, 20,480-row sample).
- Parquet is registered as a `Uint8Array` buffer and read with `read_parquet`; the local
  worker resolves the format extension itself.
- File type is chosen by extension (`.csv`, `.parquet`); anything else is rejected before
  reading.

## Drift

Drift is computed for the compared (non-key) columns after the diff:

- Null counts per column are computed on the full table with
  `COUNT(*) FILTER (WHERE col IS NULL)`.
- Numeric columns use a deterministic reservoir sample of up to 20,000 non-null values per
  side. PSI uses ten quantile bins derived from the left sample; KS compares the empirical
  CDFs.
- Categorical columns use PSI over the top 20 combined categories plus an "other" bucket.
- A verdict takes the worst of PSI (0.10/0.25), KS (0.20/0.50), and absolute null movement
  (5/15 percentage points).
- Small populations make PSI unstable; the UI states the sample basis instead of pretending
  the number is exact.

## Repair script

`buildRepairSql` emits a transaction that makes `right_snapshot` match `left_snapshot` on
the selected keys:

- updated rows copy every compared column with `UPDATE ... FROM`;
- rows only on the left are inserted with `INSERT ... WHERE NOT EXISTS`;
- rows only on the right are deleted with `DELETE ... WHERE NOT EXISTS`;
- every join uses `IS NOT DISTINCT FROM`; no data values are inlined;
- sections with zero affected rows are omitted, and the file names placeholder tables so
  the user must rename them deliberately;
- schema drift and column reordering are out of scope and stated in the comments.

## Engine

`@duckdb/duckdb-wasm` is instantiated with the locally bundled MVP WASM module and browser
worker (no CDN at runtime). Registration uses an incrementing virtual filename and
`CREATE OR REPLACE VIEW`, so replacing a file never requires a page reload. Arrow results
are converted to plain rows; BigInt values outside the safe integer range become strings.

## UI

- Two drop zones (click or drag) for CSV and Parquet; each shows filename, row count,
  columns, and format.
- Shared-column chips select the key; a suggestion prefers `sku`, `id`, `key`, `code`, `email`,
  then the first shared column.
- Summary counts for added/removed/changed, a scrollable table with status pills, changed-cell
  highlighting, the generated SQL in a disclosure with a copy button, CSV export, and a
  `repair.sql` download.
- A drift table shows PSI, KS, null shares, and a verdict per compared column, with the
  sampling basis and thresholds stated in the UI.
- Type-drift warnings compare DuckDB's inferred types for shared columns.
- Timing lines report how long a snapshot parse and a diff (including audits and drift) took.
- A built-in two-week supplier catalog sample (CSV and ZSTD Parquet copies) exercises the
  whole path; `?demo=1` loads the CSV pair.

## Non-goals

- No cloud storage, accounts, or telemetry.
- No CSV dialect editor in v0.1; DuckDB's sniffer decides delimiter/quoting.
- No duplicate-key validation before the join.
- No Excel (`.xlsx`) input; CSV and Parquet only.
- No automatic execution of `repair.sql`; it is generated for review.
- No server-side rendering; the app is a static bundle.
