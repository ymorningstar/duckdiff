# duckdiff

**Diff two CSV snapshots with a real SQL database inside your browser tab. The files never leave the page.**

[![License: MIT](https://img.shields.io/badge/License-MIT-success.svg)](LICENSE)
[![CI](https://github.com/ymorningstar/duckdiff/actions/workflows/ci.yml/badge.svg)](https://github.com/ymorningstar/duckdiff/actions/workflows/ci.yml)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-success.svg)
![React 19](https://img.shields.io/badge/React-19-success.svg)
![DuckDB-WASM 1.32](https://img.shields.io/badge/DuckDB--WASM-1.32-success.svg)
![Local-first](https://img.shields.io/badge/Local--first-no%20upload-success.svg)

Drop last week's supplier price list and this week's. duckdiff parses both CSVs with
**DuckDB-WASM**, joins them on the key columns you choose with null-safe SQL, and shows
added, removed, and changed rows — plus the generated SQL and a CSV export. No backend,
no account, no upload.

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
    A[left.csv] --> C[DuckDB-WASM worker]
    B[right.csv] --> C
    C --> D[views: left, right]
    D --> E[generated full-outer diff SQL]
    E --> F[Arrow results -> plain rows]
    F --> G[React table + summary]
    F --> H[CSV export]
    E --> I[SQL disclosure + copy]
    C --> J[key audit queries<br/>duplicates · NULL keys]
```

```text
src/
├── engine/
│   ├── sql.ts        # quoting, schema planning, diff SQL, audits (pure)
│   ├── csv.ts        # RFC-4180-style escaping, export, download
│   ├── browser.ts    # local DuckDB-WASM worker, file registration, Arrow bridge
│   └── *.test.ts     # 29 vitest tests over the pure core
├── App.tsx           # drop zones, key chips, results, SQL, export
├── samples.ts        # two-week supplier catalog demo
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

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server with the WASM assets served locally |
| `npm run build` | `tsc -b` + production bundle into `dist/` |
| `npm run preview` | serve the production bundle |
| `npm test` | 29 vitest tests over SQL planning, auditing, and CSV |
| `npm run typecheck` | strict TypeScript, no emit |

## Using the app

1. **Load two snapshots.** Click or drag CSVs. Each card shows the filename, row count,
   and column list that DuckDB inferred. Files over 64 MB are rejected before parsing.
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
5. **Take the evidence.** Open the SQL disclosure, copy it, or export the diff as
   `duckdiff.csv` with status, key columns, and `<column>__left` / `<column>__right`
   values.

The sample button runs a two-week supplier catalog: five rows before, five after, with
`SKU-1001`–`SKU-1003` changed, `SKU-1004`/`SKU-1005` retired, and `SKU-1006`/`SKU-1007`
introduced. The expected result is **7 rows: 2 added, 2 removed, 3 changed** — and the
browser verification in the benchmark file asserts exactly that.

## What is tested, and what is not

The pure core has 29 vitest tests:

- identifier quoting, including hostile names and embedded quotes;
- schema planning (common/left-only/right-only, composite keys, key-only diffs);
- rejection of empty, duplicate, reserved, and overlapping key/compare columns;
- the exact generated SQL pieces, including the union reading keys from **both** sides;
- duplicate-key and NULL-key audit SQL;
- CSV escaping for commas, quotes, CRLF, and nulls;
- summary counting and cell formatting.

The DuckDB engine path is verified in a real browser during release (cold start and query
timings are in the benchmark file), not mocked in Node. CI builds the production bundle
on Node 22 and 24, which catches worker/WASM wiring regressions but cannot click the UI.

## Measured cost

From `benchmarks/RESULTS.md` (Windows 11, Chromium preview, production build measured
separately from dev-server timings):

| Signal | Value |
| --- | ---: |
| DuckDB WASM raw / gzip | 39.4 MB / 8.9 MB |
| App JS raw / gzip | 430 kB / 119 kB |
| Production build | 1.78 s |
| Cold start (sample click → results, dev server) | 2,059 ms |
| Warm diff + key audits (engine-reported) | 237 ms |
| Tests | 29 in ~0.45 s |

## Where it is deliberately narrow

- **CSV only.** Excel and Parquet are not exposed in the UI yet, even though DuckDB can
  read them.
- **Duplicate keys are not deduplicated.** The audit tells you how many exist; the join
  still multiplies them, which is standard SQL semantics and a real footgun for a diff
  tool. Read the warning before trusting counts.
- **Type inference is per file.** DuckDB sniffs each CSV independently. If column types
  drift, comparisons can still work through implicit casts, or fail with a binder error;
  the type-drift banner exists to make that visible.
- **CSV dialect is DuckDB's default sniff.** A custom delimiter or encoding option is not
  in v0.1.
- **The engine is large.** 8.9 MB gzip is a deliberate local-first trade-off versus
  uploading files to a service.
- **No row-level diff for reordered columns.** Matching is by key, so a column rename
  shows up as left-only/right-only schema drift rather than a mapped change.

## FAQ

**Do my files leave the browser?** No. The CSV text is registered as a virtual file in
DuckDB-WASM inside a Web Worker in the same tab. There is no fetch to a server in the
diff path.

**Why did a row show as `changed` when only whitespace differs?** DuckDB compares the
typed values it inferred. `"4.60"` and `4.6` may both become `DOUBLE 4.6` and compare
equal; `" steel"` and `"steel"` stay different strings. The app shows what the engine
saw, not a normalization layer.

**Why is `added` missing?** If keys live only on the right, the union must include both
sides — an early internal build unioned the left twice, and the browser check caught it.
The regression test now asserts `SELECT ... FROM r` is present.

**Can I use it with 100,000 rows?** DuckDB can scan that quickly, but the app has no
large-file benchmark and the 64 MB text cap applies. Try it; the honest answer is that
only the sample and 5-row fixtures were measured.

**Is there a CLI?** No. The deliverable is the browser app; a Node CLI would duplicate
what `duckdb` already does better on the command line.

## License

MIT © Youssif Abdelfattah. See [LICENSE](LICENSE).
