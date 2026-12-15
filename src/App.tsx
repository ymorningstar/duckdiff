import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import { diffRowsToCsv, downloadCsv, downloadText } from "./engine/csv";
import {
  MAX_FILE_BYTES,
  errorMessage,
  getEngine,
  type DiffRow,
  type SnapshotFormat,
  type SnapshotInfo,
} from "./engine/browser";
import type { DriftRow } from "./engine/drift";
import {
  buildDiffSql,
  buildRepairSql,
  formatCell,
  planComparison,
  suggestKeyColumns,
  summarizeRows,
  type KeyAudit,
  type SchemaPlan,
} from "./engine/sql";
import { LEFT_SAMPLE, RIGHT_SAMPLE } from "./samples";

type Side = "left" | "right";

interface LoadedSnapshot {
  filename: string;
  info: SnapshotInfo;
}

interface SnapshotCardProps {
  side: Side;
  eyebrow: string;
  hint: string;
  snapshot: LoadedSnapshot | null;
  busy: boolean;
  onFile: (side: Side, file: File) => void;
}

function SnapshotCard({ side, eyebrow, hint, snapshot, busy, onFile }: SnapshotCardProps) {
  const inputId = `snapshot-${side}`;
  const [dragging, setDragging] = useState(false);

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) onFile(side, file);
    event.target.value = "";
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) onFile(side, file);
  };

  return (
    <article
      className={`snapshot-card ${dragging ? "is-dragging" : ""} ${snapshot ? "is-loaded" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <header>
        <span className="eyebrow">{eyebrow}</span>
        <span className={`dot ${snapshot ? "dot-ready" : ""}`} aria-hidden="true" />
      </header>
      {snapshot ? (
        <>
          <h2 title={snapshot.filename}>{snapshot.filename}</h2>
          <p className="snapshot-meta">
            {snapshot.info.rowCount.toLocaleString()} rows · {snapshot.info.columns.length} columns ·{" "}
            {snapshot.info.format.toUpperCase()}
          </p>
          <p className="snapshot-columns">{snapshot.info.columns.join(" · ")}</p>
        </>
      ) : (
        <>
          <h2>{hint}</h2>
          <p className="snapshot-meta">
            CSV or Parquet. Parsed by DuckDB-WASM, not by regex.
          </p>
        </>
      )}
      <label className={`file-button ${busy ? "is-disabled" : ""}`} htmlFor={inputId}>
        {snapshot ? "Replace file" : "Choose file"}
      </label>
      <input
        id={inputId}
        className="visually-hidden"
        type="file"
        accept=".csv,.parquet,text/csv,application/vnd.apache.parquet"
        onChange={handleChange}
        disabled={busy}
      />
    </article>
  );
}

function safePreview(
  left: LoadedSnapshot | null,
  right: LoadedSnapshot | null,
  keys: string[],
): SchemaPlan | null {
  if (!left || !right || keys.length === 0) return null;
  try {
    return planComparison(left.info.columns, right.info.columns, keys);
  } catch {
    return null;
  }
}

function App() {
  const engine = useRef(getEngine()).current;
  const demoStarted = useRef(false);
  const [left, setLeft] = useState<LoadedSnapshot | null>(null);
  const [right, setRight] = useState<LoadedSnapshot | null>(null);
  const [keys, setKeys] = useState<string[]>([]);
  const [plan, setPlan] = useState<SchemaPlan | null>(null);
  const [rows, setRows] = useState<DiffRow[] | null>(null);
  const [sql, setSql] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("Load two CSV snapshots, or run the sample diff.");
  const [audits, setAudits] = useState<{ left: KeyAudit; right: KeyAudit } | null>(null);
  const [drift, setDrift] = useState<DriftRow[] | null>(null);
  const [repairSql, setRepairSql] = useState("");
  const [copied, setCopied] = useState(false);

  const commonColumns =
    left && right
      ? left.info.columns.filter((column) => right.info.columns.includes(column))
      : [];
  const bothLoaded = Boolean(left && right);
  const previewPlan = safePreview(left, right, keys);
  const typeChanges =
    left && right
      ? commonColumns.flatMap((column) => {
          const before = left.info.types[column];
          const after = right.info.types[column];
          return before && after && before !== after ? [`${column}: ${before} → ${after}`] : [];
        })
      : [];

  const loadSide = async (
    side: Side,
    filename: string,
    payload: string | Uint8Array,
    format: SnapshotFormat,
  ) => {
    const info = await engine.loadSnapshot(side, payload, format);
    const loaded: LoadedSnapshot = { filename, info };
    if (side === "left") setLeft(loaded);
    else setRight(loaded);
    return loaded;
  };

  const onFile = async (side: Side, file: File) => {
    const lower = file.name.toLowerCase();
    const format: SnapshotFormat | null = lower.endsWith(".parquet")
      ? "parquet"
      : lower.endsWith(".csv")
        ? "csv"
        : null;
    if (format === null) {
      setError("duckdiff reads CSV and Parquet snapshots only.");
      setStatus("File rejected by extension.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError(`${file.name} is larger than the ${MAX_FILE_BYTES / (1024 * 1024)} MB limit.`);
      setStatus("File rejected before reading.");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(`Parsing ${file.name} as ${format.toUpperCase()} with DuckDB-WASM…`);
    const started = performance.now();
    try {
      const payload: string | Uint8Array =
        format === "csv" ? await file.text() : new Uint8Array(await file.arrayBuffer());
      await loadSide(side, file.name, payload, format);
      setRows(null);
      setPlan(null);
      setSql("");
      setAudits(null);
      setDrift(null);
      setRepairSql("");
      const elapsed = Math.round(performance.now() - started);
      setStatus(`${file.name} parsed in ${elapsed} ms. Choose key columns, then run the diff.`);
    } catch (caught) {
      setError(errorMessage(caught));
      setStatus("Parsing failed.");
    } finally {
      setBusy(false);
    }
  };

  const execute = async (
    leftSnapshot: LoadedSnapshot,
    rightSnapshot: LoadedSnapshot,
    selectedKeys: string[],
  ) => {
    const nextPlan = planComparison(
      leftSnapshot.info.columns,
      rightSnapshot.info.columns,
      selectedKeys,
    );
    const nextSql = buildDiffSql({
      leftTable: "left",
      rightTable: "right",
      keyColumns: nextPlan.keyColumns,
      compareColumns: nextPlan.compareColumns,
    });
    const driftColumns = nextPlan.compareColumns.map((column) => ({
      column,
      type: rightSnapshot.info.types[column] ?? leftSnapshot.info.types[column] ?? "",
    }));
    const started = performance.now();
    const [result, leftAudit, rightAudit, driftRows] = await Promise.all([
      engine.diff({
        leftTable: "left",
        rightTable: "right",
        keyColumns: nextPlan.keyColumns,
        compareColumns: nextPlan.compareColumns,
      }),
      engine.auditKeys("left", nextPlan.keyColumns),
      engine.auditKeys("right", nextPlan.keyColumns),
      engine.drift(driftColumns),
    ]);
    const summary = summarizeRows(result);
    setPlan(nextPlan);
    setSql(nextSql);
    setRows(result);
    setAudits({ left: leftAudit, right: rightAudit });
    setDrift(driftRows);
    setRepairSql(
      buildRepairSql(nextPlan.keyColumns, nextPlan.compareColumns, {
        added: summary.added,
        removed: summary.removed,
        changed: summary.changed,
      }),
    );
    const elapsed = Math.round(performance.now() - started);
    setStatus(
      `${result.length.toLocaleString()} differing rows found in ${elapsed} ms. ` +
        `Distribution drift checked on ${driftRows.length} compared ${
          driftRows.length === 1 ? "column" : "columns"
        }.`,
    );
    return nextPlan;
  };

  const runDiff = async () => {
    if (!left || !right) return;
    setBusy(true);
    setError(null);
    setStatus("Running the diff inside the WebAssembly worker…");
    try {
      await execute(left, right, keys);
    } catch (caught) {
      setError(errorMessage(caught));
      setStatus("The diff query failed.");
    } finally {
      setBusy(false);
    }
  };

  const loadSampleSet = async (format: SnapshotFormat) => {
    setBusy(true);
    setError(null);
    setStatus(
      format === "csv"
        ? "Loading the two-week supplier catalog sample…"
        : "Loading the local Parquet copies of the sample…",
    );
    try {
      let leftSnapshot: LoadedSnapshot;
      let rightSnapshot: LoadedSnapshot;
      if (format === "csv") {
        leftSnapshot = await loadSide("left", LEFT_SAMPLE.filename, LEFT_SAMPLE.csv, "csv");
        rightSnapshot = await loadSide("right", RIGHT_SAMPLE.filename, RIGHT_SAMPLE.csv, "csv");
      } else {
        const [leftResponse, rightResponse] = await Promise.all([
          fetch("samples/supplier-week-41.parquet"),
          fetch("samples/supplier-week-42.parquet"),
        ]);
        if (!leftResponse.ok || !rightResponse.ok) {
          throw new Error("The Parquet sample files are missing from this build.");
        }
        const [leftBuffer, rightBuffer] = await Promise.all([
          leftResponse.arrayBuffer(),
          rightResponse.arrayBuffer(),
        ]);
        leftSnapshot = await loadSide(
          "left",
          "supplier-week-41.parquet",
          new Uint8Array(leftBuffer),
          "parquet",
        );
        rightSnapshot = await loadSide(
          "right",
          "supplier-week-42.parquet",
          new Uint8Array(rightBuffer),
          "parquet",
        );
      }
      const common = leftSnapshot.info.columns.filter((column) =>
        rightSnapshot.info.columns.includes(column),
      );
      const suggested = suggestKeyColumns(common);
      setKeys(suggested);
      await execute(leftSnapshot, rightSnapshot, suggested);
    } catch (caught) {
      setError(errorMessage(caught));
      setStatus("The sample diff failed.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!bothLoaded || !left || !right) {
      setKeys([]);
      setPlan(null);
      return;
    }
    setKeys(suggestKeyColumns(commonColumns));
    setPlan(null);
    setRows(null);
    setSql("");
    setAudits(null);
    setDrift(null);
    setRepairSql("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left, right]);

  useEffect(() => {
    if (demoStarted.current) return;
    const wantsDemo = new URLSearchParams(window.location.search).get("demo") === "1";
    if (wantsDemo) {
      demoStarted.current = true;
      void loadSampleSet("csv");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleKey = (column: string) => {
    setRows(null);
    setPlan(null);
    setSql("");
    setAudits(null);
    setDrift(null);
    setRepairSql("");
    setStatus("Key selection changed. Run the diff to refresh.");
    setKeys((previous) =>
      previous.includes(column)
        ? previous.filter((item) => item !== column)
        : [...previous, column],
    );
  };

  const summary = rows ? summarizeRows(rows) : null;
  const compareColumns = plan?.compareColumns ?? [];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
          </span>
          <span className="brand-name">duckdiff</span>
        </div>
        <p className="topbar-tagline">Two exports. One honest diff. Zero uploads.</p>
        <span className="engine-badge">DuckDB-WASM · local</span>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Supplier catalog reconciliation · CSV + Parquet</p>
            <h1>
              See exactly what changed
              <span className="accent"> between two snapshots.</span>
            </h1>
            <p className="hero-lede">
              Drop last week&apos;s price list and this week&apos;s. DuckDB-WASM parses CSV
              or Parquet in your tab, joins them on the keys you choose, and shows added,
              removed, and changed rows — with distribution drift, the generated SQL, a
              repair script, and a CSV export.
            </p>
          </div>
          <aside className="hero-panel">
            <p className="panel-title">Start with real data</p>
            <p className="panel-copy">
              A two-week supplier catalog: 5 rows before, 5 after, prices and lead times
              moved, two SKUs retired, two introduced. The Parquet copies are the same
              rows, stored as ZSTD-compressed Parquet.
            </p>
            <button
              className="primary-button"
              onClick={() => void loadSampleSet("csv")}
              disabled={busy}
            >
              {busy ? "Working…" : "Run the CSV sample"}
            </button>
            <button
              className="ghost-button sample-parquet"
              onClick={() => void loadSampleSet("parquet")}
              disabled={busy}
            >
              Run the Parquet sample
            </button>
            <p className="panel-footnote">No account, no server, no file picker tricks.</p>
          </aside>
        </section>

        <section className="snapshot-grid" aria-label="Snapshot inputs">
          <SnapshotCard
            side="left"
            eyebrow="Before"
            hint="Drop the earlier snapshot"
            snapshot={left}
            busy={busy}
            onFile={(side, file) => void onFile(side, file)}
          />
          <SnapshotCard
            side="right"
            eyebrow="After"
            hint="Drop the newer snapshot"
            snapshot={right}
            busy={busy}
            onFile={(side, file) => void onFile(side, file)}
          />
        </section>

        {error && (
          <div className="error-banner" role="alert">
            <strong>DuckDB said no.</strong> {error}
          </div>
        )}

        <section className={`controls ${bothLoaded ? "" : "is-muted"}`} aria-label="Diff settings">
          <div className="controls-head">
            <div>
              <p className="eyebrow">Join contract</p>
              <h2>Match rows by</h2>
            </div>
            <button
              className="primary-button"
              onClick={() => void runDiff()}
              disabled={!bothLoaded || keys.length === 0 || busy}
            >
              Run the diff
            </button>
          </div>
          {bothLoaded ? (
            <>
              <div className="key-row" role="group" aria-label="Key columns">
                {commonColumns.map((column) => {
                  const active = keys.includes(column);
                  return (
                    <button
                      key={column}
                      type="button"
                      className={`key-chip ${active ? "is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => toggleKey(column)}
                    >
                      {column}
                    </button>
                  );
                })}
              </div>
              <p className="controls-note">
                {keys.length === 0
                  ? "Pick at least one shared column to identify a row."
                  : `Comparing ${previewPlan?.compareColumns.length ?? 0} non-key ${
                      (previewPlan?.compareColumns.length ?? 0) === 1 ? "column" : "columns"
                    } with IS DISTINCT FROM.`}
              </p>
              {previewPlan &&
              (previewPlan.leftOnly.length > 0 ||
                previewPlan.rightOnly.length > 0 ||
                typeChanges.length > 0) ? (
                <p className="schema-warning">
                  {previewPlan.leftOnly.length > 0 || previewPlan.rightOnly.length > 0
                    ? `Schema drift: left-only ${previewPlan.leftOnly.join(", ") || "none"}; right-only ${
                        previewPlan.rightOnly.join(", ") || "none"
                      }. `
                    : ""}
                  {typeChanges.length > 0 ? `Type drift: ${typeChanges.join("; ")}.` : ""}
                </p>
              ) : null}
            </>
          ) : (
            <p className="controls-note">Both snapshots are needed before keys can be suggested.</p>
          )}
        </section>

        <p className="status-line" aria-live="polite">
          {status}
        </p>

        {rows && plan && summary && (
          <section className="results" aria-label="Diff results">
            <div className="summary-row">
              <div className="summary-chip chip-added">
                <span>{summary.added.toLocaleString()}</span> added
              </div>
              <div className="summary-chip chip-removed">
                <span>{summary.removed.toLocaleString()}</span> removed
              </div>
              <div className="summary-chip chip-changed">
                <span>{summary.changed.toLocaleString()}</span> changed
              </div>
              <button
                className="ghost-button"
                onClick={() =>
                  downloadCsv(
                    "duckdiff.csv",
                    diffRowsToCsv(plan.keyColumns, plan.compareColumns, rows),
                  )
                }
              >
                Export diff CSV
              </button>
              <button
                className="ghost-button"
                onClick={() => downloadText("repair.sql", repairSql, "text/plain;charset=utf-8")}
                disabled={summary.total === 0}
              >
                Download repair.sql
              </button>
            </div>

            {audits &&
            (audits.left.duplicates > 0 ||
              audits.right.duplicates > 0 ||
              audits.left.nullKeys > 0 ||
              audits.right.nullKeys > 0) ? (
              <p className="audit-warning" role="status">
                Key audit: left has {audits.left.duplicates.toLocaleString()} duplicate key{" "}
                {audits.left.duplicates === 1 ? "row" : "rows"} and{" "}
                {audits.left.nullKeys.toLocaleString()} null key rows; right has{" "}
                {audits.right.duplicates.toLocaleString()} duplicate key{" "}
                {audits.right.duplicates === 1 ? "row" : "rows"} and{" "}
                {audits.right.nullKeys.toLocaleString()} null key rows. Duplicate keys multiply
                join matches.
              </p>
            ) : null}

            {drift && drift.length > 0 ? (
              <div className="drift">
                <div className="drift-head">
                  <div>
                    <p className="eyebrow">Distribution drift</p>
                    <h2>Did the shape change, not just the rows?</h2>
                  </div>
                  <p className="drift-note">
                    PSI and KS use reservoir samples of up to 20,000 non-null values per side;
                    null rates use the full table. Watch at PSI 0.10 / KS 0.20 / null shift 5
                    points, shift at 0.25 / 0.50 / 15.
                  </p>
                </div>
                <div className="table-wrap">
                  <table className="drift-table">
                    <caption className="visually-hidden">
                      Distribution drift between the two snapshots
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Column</th>
                        <th scope="col">PSI</th>
                        <th scope="col">KS</th>
                        <th scope="col">Nulls before → after</th>
                        <th scope="col">Verdict</th>
                      </tr>
                    </thead>
                    <tbody>
                      {drift.map((row) => (
                        <tr key={row.column}>
                          <td className="drift-column">
                            {row.column}
                            <span className="drift-kind">{row.kind}</span>
                          </td>
                          <td>{row.psi.toFixed(3)}</td>
                          <td>{row.ks === null ? "—" : row.ks.toFixed(3)}</td>
                          <td>
                            {(row.leftNullRate * 100).toFixed(1)}% →{" "}
                            {(row.rightNullRate * 100).toFixed(1)}%
                          </td>
                          <td>
                            <span className={`drift-chip drift-${row.verdict}`}>{row.verdict}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="drift-footnote">
                  repair.sql targets tables named <code>left_snapshot</code> and{" "}
                  <code>right_snapshot</code>; rename them to your real tables before running.
                </p>
              </div>
            ) : null}

            <div className="table-wrap">
              <table>
                <caption className="visually-hidden">
                  Rows that differ between the two snapshots
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    {plan.keyColumns.map((column) => (
                      <th scope="col" key={column}>
                        {column}
                      </th>
                    ))}
                    {compareColumns.map((column) => (
                      <th scope="col" key={column}>
                        {column}
                        <span className="th-sub">before → after</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={1 + plan.keyColumns.length + compareColumns.length} className="empty">
                        The snapshots agree on every key. Nothing to diff.
                      </td>
                    </tr>
                  ) : (
                    rows.map((row, rowIndex) => {
                      const kind = String(row.__status ?? "changed");
                      return (
                        <tr key={rowIndex} className={`row-${kind}`}>
                          <td>
                            <span className={`pill pill-${kind}`}>{kind}</span>
                          </td>
                          {plan.keyColumns.map((column) => (
                            <td key={column} className="key-cell">
                              {formatCell(row[column])}
                            </td>
                          ))}
                          {compareColumns.map((column) => {
                            const before = row[`${column}__left`];
                            const after = row[`${column}__right`];
                            if (kind === "added") return <td key={column}>{formatCell(after)}</td>;
                            if (kind === "removed") return <td key={column}>{formatCell(before)}</td>;
                            const different = formatCell(before) !== formatCell(after);
                            if (!different) {
                              return (
                                <td key={column} className="cell-same">
                                  {formatCell(before)}
                                </td>
                              );
                            }
                            return (
                              <td key={column} className="cell-changed">
                                {formatCell(before)}
                                <span className="arrow" aria-label="changed to">
                                  {" "}
                                  →{" "}
                                </span>
                                {formatCell(after)}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <details className="sql-box">
              <summary>Show the generated SQL</summary>
              <div className="sql-actions">
                <button
                  className="ghost-button"
                  type="button"
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(sql)
                      .then(() => {
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1600);
                      })
                      .catch(() => setStatus("Clipboard permission denied; select the SQL manually."));
                  }}
                >
                  {copied ? "Copied" : "Copy SQL"}
                </button>
              </div>
              <pre>{sql}</pre>
            </details>
          </section>
        )}
      </main>

      <footer>
        <p>
          Local-first: the CSV and Parquet bytes stay in this tab and are parsed by
          DuckDB-WASM. MIT licensed.
        </p>
      </footer>
    </div>
  );
}

export default App;
