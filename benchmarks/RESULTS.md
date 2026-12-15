# Measured results

These numbers come from the production build and from the app running in a real browser
on the machine below. The browser timings were taken with `performance.now()` while the
preview pane drove the UI, not estimated.

## Environment

| Component | Version |
| --- | --- |
| OS | Windows 11 Pro (10.0.26300) |
| Browser | Chromium preview pane (desktop) |
| Node.js | 24.11.0 |
| npm | 11.7.0 |
| Vite | 8.4.3 |
| TypeScript | 5.9.3 |
| React | 19.3.x |
| @duckdb/duckdb-wasm | 1.32.0 |

## Production bundle

Output of `npm run build` (Vite 8.4.3). The WASM asset carries the full analytical
engine, which is why it dominates the download.

| Asset | Raw | gzip |
| --- | ---: | ---: |
| `index.html` | 0.56 kB | 0.35 kB |
| CSS | 9.43 kB | 2.83 kB |
| App JS | 439.59 kB | 122.21 kB |
| DuckDB worker JS | 844.64 kB | (served as-is) |
| **DuckDB WASM** | **39,362.65 kB** | **8,863.96 kB** |

Build time in this run: **2.69 s** (`tsc -b && vite build`), after dependencies were
installed. The WASM binary is bundled locally (not fetched from a CDN), so a deployment
ships ~40 MB of static assets. That is the honest cost of running a real database
engine in the tab; the README calls it out instead of hiding it. The Parquet sample
fixtures (`public/samples/*.parquet`, 1,162 and 1,161 bytes) are copied as static assets.

## In-browser demo

The built-in sample is two five-row supplier catalogs (six columns each) with two added
SKUs, two removed SKUs, and three changed rows.

| Measurement | Result |
| --- | ---: |
| Diff + key audits + drift, CSV sample (engine-reported) | **989 ms** |
| Diff + key audits + drift, Parquet sample (engine-reported) | **325 ms** |
| Differing rows found | 7 (2 added, 2 removed, 3 changed) |
| Drift columns evaluated | 5 (3 numeric, 2 categorical) |

Notes:

- Both timings were taken on the Vite **dev** server in the browser preview pane after
  WASM instantiation, so they measure the query path, not cold start. The earlier build's
  cold-start number (2,059 ms) is not comparable because drift was not part of it.
- The engine-reported time includes the generated diff query, two duplicate-key audits,
  two NULL-key audits, five null-count scans, and ten reservoir samples (two per compared
  column) — each in a fresh Web Worker connection.
- The sample is tiny. Query time is dominated by DuckDB query compilation and Arrow
  bridging, not by row scanning; a 100,000-row file will be slower, but no large-file
  benchmark was run in this environment. On five rows, PSI with ten bins is extreme by
  construction; the drift thresholds assume a population.

## Tests

| Suite | Result |
| --- | ---: |
| `vitest run` | 56 tests, 4 files, ~1.4 s |
| `npm run typecheck` | clean (strict, no unused locals, bundler resolution) |
| `npm run build` | clean |

The unit suite covers pure SQL, drift, repair, and CSV code. The DuckDB path itself is
verified in the browser (CSV and Parquet runs above), not mocked in Node.

## A regression worth recording

The first install resolved `@duckdb/duckdb-wasm@1.33.1-dev57.0` because that package's
`latest` tag currently points at a dev build. Two things surfaced in the browser:

1. the MVP worker raised `_setThrew is not defined` on the query path, which masked the
   real error;
2. the generated SQL unioned key columns **from the left snapshot twice**, so added rows
   never appeared (`0 added` instead of `2`).

Pinning the stable `1.32.0` removed the worker error, and the union was corrected and
covered by a regression test. The browser then reported the expected `7 differing rows`
with `2 added, 2 removed, 3 changed`. This is why the repo has an actual browser check
in its release procedure instead of trusting the build alone.
