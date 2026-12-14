import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import { diffRowsToCsv, downloadCsv } from "./engine/csv";
import {
  MAX_CSV_BYTES,
  errorMessage,
  getEngine,
  type DiffRow,
  type SnapshotInfo,
} from "./engine/browser";
import {
  buildDiffSql,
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
            {snapshot.info.rowCount.toLocaleString()} rows · {snapshot.info.columns.length} columns
          </p>
          <p className="snapshot-columns">{snapshot.info.columns.join(" · ")}</p>
        </>
      ) : (
        <>
          <h2>{hint}</h2>
          <p className="snapshot-meta">CSV with a header row. Parsed by DuckDB, not by regex.</p>
        </>
      )}
      <label className={`file-button ${busy ? "is-disabled" : ""}`} htmlFor={inputId}>
        {snapshot ? "Replace CSV" : "Choose CSV"}
      </label>
      <input
        id={inputId}
        className="visually-hidden"
        type="file"
        accept=".csv,text/csv"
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

  const loadSide = async (side: Side, filename: string, csv: string) => {
    const info = await engine.loadSnapshot(side, csv);
    const loaded: LoadedSnapshot = { filename, info };
    if (side === "left") setLeft(loaded);
    else setRight(loaded);
    return loaded;
  };

  const onFile = async (side: Side, file: File) => {
    if (file.size > MAX_CSV_BYTES) {
      setError(`${file.name} is larger than the ${MAX_CSV_BYTES / (1024 * 1024)} MB limit.`);
      setStatus("File rejected before reading.");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(`Parsing ${file.name} with DuckDB-WASM…`);
    const started = performance.now();
    try {
      const csv = await file.text();
      await loadSide(side, file.name, csv);
      setRows(null);
      setPlan(null);
      setSql("");
      setAudits(null);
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
    const started = performance.now();
    const [result, leftAudit, rightAudit] = await Promise.all([
      engine.diff({
        leftTable: "left",
        rightTable: "right",
        keyColumns: nextPlan.keyColumns,
        compareColumns: nextPlan.compareColumns,
      }),
      engine.auditKeys("left", nextPlan.keyColumns),
      engine.auditKeys("right", nextPlan.keyColumns),
    ]);
    setPlan(nextPlan);
    setSql(nextSql);
    setRows(result);
    setAudits({ left: leftAudit, right: rightAudit });
    const elapsed = Math.round(performance.now() - started);
    setStatus(`${result.length.toLocaleString()} differing rows found in ${elapsed} ms.`);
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

  const loadSample = async () => {
    setBusy(true);
    setError(null);
    setStatus("Loading the two-week supplier catalog sample…");
    try {
      const leftSnapshot = await loadSide("left", LEFT_SAMPLE.filename, LEFT_SAMPLE.csv);
      const rightSnapshot = await loadSide("right", RIGHT_SAMPLE.filename, RIGHT_SAMPLE.csv);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left, right]);

  useEffect(() => {
    if (demoStarted.current) return;
    const wantsDemo = new URLSearchParams(window.location.search).get("demo") === "1";
    if (wantsDemo) {
      demoStarted.current = true;
      void loadSample();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleKey = (column: string) => {
    setRows(null);
    setPlan(null);
    setSql("");
    setAudits(null);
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
            <p className="eyebrow">Supplier catalog reconciliation</p>
            <h1>
              See exactly what changed
              <span className="accent"> between two CSV snapshots.</span>
            </h1>
            <p className="hero-lede">
              Drop last week&apos;s price list and this week&apos;s. DuckDB-WASM parses both
              files in your tab, joins them on the keys you choose, and shows added,
              removed, and changed rows — with the generated SQL and a CSV export.
            </p>
          </div>
          <aside className="hero-panel">
            <p className="panel-title">Start with real data</p>
            <p className="panel-copy">
              A two-week supplier catalog: 5 rows before, 5 after, prices and lead times
              moved, two SKUs retired, two introduced.
            </p>
            <button className="primary-button" onClick={() => void loadSample()} disabled={busy}>
              {busy ? "Working…" : "Run the sample diff"}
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
          Local-first: the CSV bytes stay in this tab and are parsed by DuckDB-WASM.
          MIT licensed.
        </p>
      </footer>
    </div>
  );
}

export default App;
