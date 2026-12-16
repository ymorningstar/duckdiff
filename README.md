# duckdiff

**Diff two CSV or Parquet snapshots, measure distribution drift, and generate a repair script — with a real SQL database inside your browser tab. The files never leave the page.**

[![License: MIT](https://img.shields.io/badge/License-MIT-success.svg)](LICENSE)
[![CI](https://github.com/ymorningstar/duckdiff/actions/workflows/ci.yml/badge.svg)](https://github.com/ymorningstar/duckdiff/actions/workflows/ci.yml)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-success.svg)
![React 19](https://img.shields.io/badge/React-19-success.svg)
![DuckDB-WASM 1.32](https://img.shields.io/badge/DuckDB--WASM-1.32-success.svg)
![Local-first](https://img.shields.io/badge/Local--first-no%20upload-success.svg)

![Live Demo](docs/demo.gif)

*Recorded from the running app: CSV sample diff → distribution drift verdicts → generated SQL → the same flow through Parquet.*

Drop last week's supplier price list and this week's. duckdiff parses both files —
CSV or Parquet — with **DuckDB-WASM**, joins them on the key columns you choose with
null-safe SQL, and shows added, removed, and changed rows. It also measures whether the
distribution moved (PSI, KS, null spikes), exposes the generated SQL, and writes a
key-joined `repair.sql` you can download and review. No backend, no account, no upload.

---

## Why put a database in the tab?

A spreadsheet can highlight changed cells. It struggles when the question is relational:

- "Match these two exports on `region + sku`, not on row position."
- "Treat `NULL` as equal to `NULL` for the join, but treat `NULL → 4.60` as a change."
- "Tell me which columns actually differ, and give me the SQL you used."

A one-line DuckDB query answers all three exactly, and DuckDB compiles to WebAssembly.
The trade-off is honest: the engine binary is ~39 MB raw (~8.9 MB gzip). The payoff is a
full SQL engine with no server and no file upload. Both numbers are in
[`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

## How it is put together

```mermaid
flowchart LR
    A[left.csv / .parquet] --> C[DuckDB-WASM worker]
    B[right.csv / .parquet] --> C
    C --> D[views: left, right]
    D --> E[generated full-outer diff SQL]
    E --> F[Arrow results -> plain rows]
    F --> G[React table + summary]
    F --> H[CSV export]
    F --> R[repair.sql]
    E --> I[SQL disclosure + copy]
    C --> J[key audit queries<br/>duplicates · NULL keys]
    C --> K[drift samples + null counts]
    K --> L[PSI · KS · null delta]
```

```text
src/
├── engine/
│   ├── sql.ts        # quoting, schema planning, diff SQL, audits, repair script (pure)
│   ├── drift.ts      # PSI, KS, categorical PSI, null deltas, verdicts (pure)
│   ├── csv.ts        # RFC-4180-style escaping, export, download
│   ├── browser.ts    # local DuckDB-WASM worker, CSV/Parquet registration, drift queries
│   └── *.test.ts     # 56 vitest tests over the pure core
├── App.tsx           # drop zones, key chips, results, drift, SQL, exports
├── samples.ts        # two-week supplier catalog demo (CSV)
└── styles.css        # dark, responsive, reduced-motion aware
```

### The diff, exactly

For `key = sku` and all other shared columns compared, this is the SQL the app runs
(copied verbatim from the SQL panel):

```sql
WITH l AS (
  SELECT *, 1 AS "__duckdiff_present" FROM "left"
), r AS (
  SELECT *, 1 AS "__duckdiff_present" FROM "right"
), k AS (
      SELECT "sku" FROM l
      UNION
      SELECT "sku" FROM r
    )
SELECT
  CASE
    WHEN l."__duckdiff_present" IS NULL THEN 'added'
    WHEN r."__duckdiff_present" IS NULL THEN 'removed'
    ELSE 'changed'
  END AS "__status",
  COALESCE(l."sku", r."sku") AS "sku",
  l."product" AS "product__left",
  r."product" AS "product__right",
  l."unit_cost" AS "unit_cost__left",
  r."unit_cost" AS "unit_cost__right",
  l."currency" AS "currency__left",
  r."currency" AS "currency__right",
  l."lead_time_days" AS "lead_time_days__left",
  r."lead_time_days" AS "lead_time_days__right",
  l."active" AS "active__left",
  r."active" AS "active__right"
FROM k
LEFT JOIN l ON l."sku" IS NOT DISTINCT FROM k."sku"
LEFT JOIN r ON r."sku" IS NOT DISTINCT FROM k."sku"
WHERE l."__duckdiff_present" IS NULL
      OR r."__duckdiff_present" IS NULL
      OR l."product" IS DISTINCT FROM r."product"
        OR l."unit_cost" IS DISTINCT FROM r."unit_cost"
        OR l."currency" IS DISTINCT FROM r."currency"
        OR l."lead_time_days" IS DISTINCT FROM r."lead_time_days"
        OR l."active" IS DISTINCT FROM r."active"
ORDER BY "sku"
```

Three details matter:

1. **Presence is a sentinel, not a key test.** A row whose key happened to be `NULL`
   would fool `l.sku IS NULL` logic; `__duckdiff_present` cannot be confused with data.
2. **`IS NOT DISTINCT FROM` for matching** so `NULL` keys match `NULL` keys.
3. **`IS DISTINCT FROM` for changes** so `NULL → value` and `value → NULL` are changes,
   not silently ignored by ordinary `<>`.

### Drift: did the shape change, not just the rows?

A row-level diff cannot tell you that `unit_cost` doubled for every SKU while only three
rows were edited, or that a column quietly became 20% null. After the diff, duckdiff
samples both sides and reports, per compared column:

- **PSI** (Population Stability Index) with ten quantile bins taken from the left side.
  Identical distributions score 0; the usual reading is `< 0.10` stable, `0.10–0.25`
  watch, `> 0.25` shift.
- **KS** (two-sample Kolmogorov-Smirnov) for numeric columns: the maximum gap between
  the two empirical CDFs, from 0 to 1.
- **Null delta**: null share on each side, computed on the full table rather than the
  sample, with the movement in percentage points.
- **Verdict**: the worst of the three signals, so a null spike cannot hide behind a
  stable PSI.

Numeric samples are reservoir samples of up to 20,000 non-null values per side; text
columns use PSI over their top 20 categories plus an "other" bucket. The thresholds are
visible in the UI, and the math lives in `drift.ts` with hand-computed tests.

### The repair script

When rows differ, duckdiff generates `repair.sql` that makes `right_snapshot` agree with
`left_snapshot` on the selected keys:

1. `UPDATE ... FROM` copies every compared column for changed rows;
2. `INSERT ... WHERE NOT EXISTS` adds rows present only on the left;
3. `DELETE ... WHERE NOT EXISTS` removes rows present only on the right.

Every statement joins on the keys with `IS NOT DISTINCT FROM`; **no data values are
inlined**, so the script stays small and reviewable. It runs inside
`BEGIN TRANSACTION; ... COMMIT;`, targets placeholder table names you rename first, and
assumes identical column order for inserts. It is a suggestion to review, not an
auto-apply path.

## Run it

Requires Node 20.19+ (Node 24 tested).

**Windows (PowerShell)**

```powershell
git clone https://github.com/ymorningstar/duckdiff.git
cd duckdiff
npm ci
npm run dev
```

**macOS / Linux**

```bash
git clone https://github.com/ymorningstar/duckdiff.git
cd duckdiff
npm ci
npm run dev
```

Open `http://localhost:5173`. `npm run build` emits a static bundle in `dist/`; serve it
with any static host. `http://localhost:5173/?demo=1` loads the sample automatically.

### Why no Docker image

The output is a static bundle. Serve `dist/` from any static host or CDN; adding a
Dockerfile would only wrap nginx without changing what runs. This repository ships the
build, not a container that was never exercised.

### Windows build without Node.js

Each tag publishes `duckdiff-<version>-windows-x64.zip` under
[Releases](https://github.com/ymorningstar/duckdiff/releases/latest). Unzip it and
double-click `start.cmd`: a loopback-only static server starts on `127.0.0.1:4173` and your
browser opens the app. The ZIP embeds a Node.js runtime so the target machine needs no
Node install. It is a portable launcher, not an installer, and it is unsigned, so
SmartScreen may warn on first run. The CI job starts the packaged launcher, fetches
`index.html` and the 39 MB WASM module over loopback, and checks that `..%2F` traversal
returns 403 before publishing. Verify the archive against `SHA256SUMS.txt` first.

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server with the WASM assets served locally |
| `npm run build` | `tsc -b` + production bundle into `dist/` |
| `npm run preview` | serve the production bundle |
| `npm test` | 56 vitest tests over SQL planning, drift math, repair SQL, auditing, and CSV |
| `npm run typecheck` | strict TypeScript, no emit |

## Using the app

1. **Load two snapshots.** Click or drag CSV or Parquet files. Each card shows the
   filename, row count, column list, and format that DuckDB inferred. Files over 64 MB
   are rejected before parsing.
2. **Pick key columns.** Shared columns become chips; the app suggests `sku`, `id`,
   `key`, `code`, or `email`, then falls back to the first shared column. Composite keys
   are supported by selecting more than one chip.
3. **Run the diff.** The page reports added / removed / changed counts and renders the
   rows. For changed rows, only columns whose values actually differ get the
   `before → after` treatment; unchanged columns stay quiet.
4. **Read the audit.** Before showing results, the app also runs duplicate-key and NULL-key
   audits on both sides. Duplicate keys multiply join matches, so the warning is part of
   the result, not an afterthought. Type drift between snapshots (`unit_cost: DOUBLE →
   VARCHAR`) is flagged next to the key picker.
5. **Check drift.** The drift table reports PSI, KS, null shares, and a per-column
   verdict. A stable row count with a shifted numeric distribution is exactly the case a
   diff table alone misses.
6. **Take the evidence.** Open the SQL disclosure, copy it, export the diff as
   `duckdiff.csv` with status, key columns, and `<column>__left` / `<column>__right`
   values, or download `repair.sql`.

The sample buttons run a two-week supplier catalog — the CSV pair and the ZSTD Parquet
copies. The data is five rows before, five after, with
`SKU-1001`–`SKU-1003` changed, `SKU-1004`/`SKU-1005` retired, and `SKU-1006`/`SKU-1007`
introduced. The expected result is **7 rows: 2 added, 2 removed, 3 changed** — and the
browser verification in the benchmark file asserts exactly that.

## What is tested, and what is not

The pure core has 56 vitest tests:

- identifier quoting, including hostile names and embedded quotes;
- schema planning (common/left-only/right-only, composite keys, key-only diffs);
- rejection of empty, duplicate, reserved, and overlapping key/compare columns;
- the exact generated SQL pieces, including the union reading keys from **both** sides;
- duplicate-key and NULL-key audit SQL, plus null-stat and reservoir-sample SQL;
- PSI (including constant columns and bin counts), KS, categorical PSI, null deltas,
  verdict thresholds, and numeric-type detection;
- repair.sql update/insert/delete sections, section omission, and count validation;
- CSV escaping for commas, quotes, CRLF, and nulls;
- summary counting and cell formatting.

The DuckDB engine path — CSV and Parquet registration, drift sampling, and the diff — is
verified in a real browser during release, not mocked in Node. CI builds the production
bundle on Node 22 and 24, which catches worker/WASM wiring regressions but cannot click
the UI.

## Measured cost

From `benchmarks/RESULTS.md` (Windows 11, Chromium preview, production build measured
separately from dev-server timings):

| Signal | Value |
| --- | ---: |
| DuckDB WASM raw / gzip | 39.4 MB / 8.9 MB |
| App JS raw / gzip | 439.6 kB / 122.2 kB |
| Production build | 2.69 s |
| Diff + audits + drift, CSV sample (engine-reported, dev server) | 989 ms |
| Diff + audits + drift, Parquet sample (engine-reported, dev server) | 325 ms |
| Tests | 56 in ~1.4 s |

## Where it is deliberately narrow

- **No Excel input.** CSV and Parquet are supported; `.xlsx` would need a separate
  parser in the tab and is not exposed.
- **Drift math is sampled and binning-dependent.** Numeric PSI uses ten baseline
  quantile bins over up to 20,000 non-null values per side; categorical PSI uses the top
  20 categories. On the five-row demo the PSI values are extreme by construction — the
  thresholds assume a population, not a handful of rows. Drift is a description of the
  two snapshots, not evidence about why they differ.
- **Duplicate keys are not deduplicated.** The audit tells you how many exist; the join
  still multiplies them, which is standard SQL semantics and a real footgun for a diff
  tool. Read the warning before trusting counts.
- **Type inference is per file.** DuckDB sniffs each CSV independently; Parquet carries
  its own physical types. If types drift, comparisons can still work through implicit
  casts, or fail with a binder error; the type-drift banner exists to make that visible.
- **CSV dialect is DuckDB's default sniff.** A custom delimiter or encoding option is not
  in v0.1.
- **The engine is large.** ~8.9 MB gzip is a deliberate local-first trade-off versus
  uploading files to a service.
- **No row-level diff for reordered columns.** Matching is by key, so a column rename
  shows up as left-only/right-only schema drift rather than a mapped change.
- **repair.sql is a draft.** It does not handle schema drift, constraints, triggers, or
  column reordering, and it targets placeholder table names. Review it before running.

## FAQ

**Do my files leave the browser?** No. CSV text is registered with `registerFileText`;
Parquet bytes are registered with `registerFileBuffer`. Both live in DuckDB-WASM inside a
Web Worker in the same tab. There is no fetch to a server in the diff path.

**Why did a row show as `changed` when only whitespace differs?** DuckDB compares the
typed values it inferred. `"4.60"` and `4.6` may both become `DOUBLE 4.6` and compare
equal; `" steel"` and `"steel"` stay different strings. The app shows what the engine
saw, not a normalization layer.

**Why is `added` missing?** If keys live only on the right, the union must include both
sides — an early internal build unioned the left twice, and the browser check caught it.
The regression test now asserts `SELECT ... FROM r` is present.

**Does Parquet really go through the same engine?** Yes. The file is registered as a
binary buffer and exposed through `read_parquet`, so the same full-outer diff, audits,
drift sampling, and repair export apply. The hero panel ships ZSTD Parquet copies of the
CSV sample for a one-click check.

**Why is PSI so large on the sample?** Five rows produce ten quantile bins with almost no
observations in each, so any changed row moves a whole bin. The demo is a wiring check;
read the drift table on real snapshots, where sampling actually has a distribution to
describe.

**Can I use it with 100,000 rows?** DuckDB can scan that quickly, but the app has no
large-file benchmark and the 64 MB text cap applies. Try it; the honest answer is that
only the sample and 5-row fixtures were measured.

**Is there a CLI?** No. The deliverable is the browser app; a Node CLI would duplicate
what `duckdb` already does better on the command line.

## License

MIT © Youssif Abdelfattah. See [LICENSE](LICENSE).
