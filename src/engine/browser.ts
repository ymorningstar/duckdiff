import * as duckdb from "@duckdb/duckdb-wasm";
import mvpWasmUrl from "@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url";
import mvpWorkerUrl from "@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url";
import {
  buildDiffSql,
  buildDuplicateKeySql,
  buildNullKeySql,
  buildNullStatsSql,
  buildSampleSql,
  formatCell,
  quoteIdentifier,
  type DiffRequest,
  type KeyAudit,
  type RowStatus,
} from "./sql";
import {
  categoricalPsi,
  driftVerdict,
  isNumericType,
  ksStatistic,
  nullRates,
  psi,
  type DriftRow,
} from "./drift";

export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_CSV_BYTES = MAX_FILE_BYTES;

export type SnapshotFormat = "csv" | "parquet";

export interface SnapshotInfo {
  columns: string[];
  types: Record<string, string>;
  rowCount: number;
  format: SnapshotFormat;
}

export interface DriftColumn {
  column: string;
  type: string;
}

export type DiffRow = Record<string, unknown> & { __status?: RowStatus };

type ArrowTable = {
  numRows: number;
  schema: { fields: { name: string }[] };
  getChildAt: (index: number) => { get: (row: number) => unknown } | null;
};

function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object" && value !== null && "toString" in value) {
    return String(value);
  }
  return value;
}

function tableToRows(table: ArrowTable): DiffRow[] {
  const fields = table.schema.fields.map((field) => field.name);
  const children = fields.map((_, index) => table.getChildAt(index));
  const rows: DiffRow[] = [];
  for (let rowIndex = 0; rowIndex < table.numRows; rowIndex += 1) {
    const row: Record<string, unknown> = {};
    for (let column = 0; column < fields.length; column += 1) {
      row[fields[column]!] = normalizeValue(children[column]?.get(rowIndex) ?? null);
    }
    rows.push(row);
  }
  return rows;
}

export class DuckDiffEngine {
  private database: Promise<duckdb.AsyncDuckDB> | null = null;
  private revision = 0;
  private initialization: Promise<void> | null = null;
  private files: { left: string | null; right: string | null } = { left: null, right: null };

  get initialized(): boolean {
    return this.initialization !== null;
  }

  private getDatabase(): Promise<duckdb.AsyncDuckDB> {
    if (this.database === null) {
      this.database = this.createDatabase().catch((error: unknown) => {
        this.database = null;
        this.initialization = null;
        throw error;
      });
    }
    return this.database;
  }

  private async createDatabase(): Promise<duckdb.AsyncDuckDB> {
    const bundle = {
      mainModule: mvpWasmUrl,
      mainWorker: mvpWorkerUrl,
      pthreadWorker: null,
    };
    // The MVP worker is a classic Emscripten bundle. Loading it through a tiny
    // importScripts shim keeps Vite from rewriting it as an ES module and works
    // in both dev and the production build.
    const absoluteWorker = new URL(bundle.mainWorker, window.location.href).href;
    const shimUrl = URL.createObjectURL(
      new Blob([`importScripts(${JSON.stringify(absoluteWorker)});`], {
        type: "text/javascript",
      }),
    );
    const worker = new Worker(shimUrl);
    const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
    const database = new duckdb.AsyncDuckDB(logger, worker);
    const absoluteModule = new URL(bundle.mainModule, window.location.href).href;
    try {
      await database.instantiate(absoluteModule, bundle.pthreadWorker);
    } finally {
      URL.revokeObjectURL(shimUrl);
    }
    this.initialization = Promise.resolve();
    return database;
  }

  async loadSnapshot(
    alias: "left" | "right",
    payload: string | Uint8Array,
    format: SnapshotFormat = "csv",
  ): Promise<SnapshotInfo> {
    const size =
      typeof payload === "string" ? new TextEncoder().encode(payload).byteLength : payload.byteLength;
    if (size > MAX_FILE_BYTES) {
      throw new Error(`Snapshot exceeds the ${MAX_FILE_BYTES / (1024 * 1024)} MB limit.`);
    }
    if (format !== "csv" && format !== "parquet") {
      throw new Error(`Unsupported snapshot format: ${String(format)}.`);
    }
    const database = await this.getDatabase();
    const safeAlias = alias === "left" ? "left" : "right";
    const previousFile = this.files[safeAlias];
    const fileName = `duckdiff-${safeAlias}-${this.revision}.${format}`;
    this.revision += 1;
    if (format === "csv") {
      if (typeof payload !== "string") {
        throw new Error("CSV snapshots must be registered as text.");
      }
      await database.registerFileText(fileName, payload);
    } else {
      if (!(payload instanceof Uint8Array)) {
        throw new Error("Parquet snapshots must be registered as binary buffers.");
      }
      await database.registerFileBuffer(fileName, payload);
    }
    const connection = await database.connect();
    try {
      const source =
        format === "csv"
          ? `read_csv_auto('${fileName}', header = true, sample_size = 20480)`
          : `read_parquet('${fileName}')`;
      await connection.query(
        `CREATE OR REPLACE VIEW ${quoteIdentifier(safeAlias)} AS SELECT * FROM ${source}`,
      );
      this.files[safeAlias] = fileName;
      if (previousFile !== null) {
        try {
          await database.dropFile(previousFile);
        } catch {
          // A view may still reference it in rare error paths; leaving it is safer.
        }
      }
      const described = tableToRows(
        (await connection.query(`DESCRIBE SELECT * FROM ${quoteIdentifier(safeAlias)}`)) as ArrowTable,
      );
      const columns = described.map((row) => String(row.column_name));
      const types: Record<string, string> = {};
      for (const row of described) {
        types[String(row.column_name)] = String(row.column_type);
      }
      const counted = tableToRows(
        (await connection.query(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(safeAlias)}`)) as ArrowTable,
      );
      const rowCount = Number(counted[0]?.n ?? 0);
      return { columns, types, rowCount, format };
    } finally {
      await connection.close();
    }
  }

  private async query(sql: string): Promise<DiffRow[]> {
    const database = await this.getDatabase();
    const connection = await database.connect();
    try {
      return tableToRows((await connection.query(sql)) as ArrowTable);
    } finally {
      await connection.close();
    }
  }

  async diff(request: DiffRequest): Promise<DiffRow[]> {
    return this.query(buildDiffSql(request));
  }

  async auditKeys(alias: "left" | "right", keyColumns: readonly string[]): Promise<KeyAudit> {
    const groups = await this.query(buildDuplicateKeySql(alias, keyColumns));
    const duplicates = groups.reduce(
      (total, row) => total + Math.max(0, Number(row.copies ?? 0) - 1),
      0,
    );
    const nullRows = await this.query(buildNullKeySql(alias, keyColumns));
    return {
      duplicates,
      nullKeys: Number(nullRows[0]?.null_keys ?? 0),
    };
  }

  private async nullStats(
    alias: "left" | "right",
    columns: readonly string[],
  ): Promise<Record<string, unknown>> {
    const rows = await this.query(buildNullStatsSql(alias, columns));
    return rows[0] ?? {};
  }

  /**
   * Distribution drift for the compared columns. Numeric columns get PSI and KS over
   * reservoir samples (up to 20,000 non-null values per side); categorical columns get
   * PSI over the top categories. Null rates are computed on the full table, not on the
   * sample.
   */
  async drift(columns: readonly DriftColumn[], sampleSize = 20_000): Promise<DriftRow[]> {
    if (columns.length === 0) return [];
    const names = columns.map((entry) => entry.column);
    const [leftStats, rightStats] = await Promise.all([
      this.nullStats("left", names),
      this.nullStats("right", names),
    ]);
    const leftRows = Number(leftStats.total ?? 0);
    const rightRows = Number(rightStats.total ?? 0);
    const rows: DriftRow[] = [];
    for (const [index, entry] of columns.entries()) {
      const numeric = isNumericType(entry.type);
      const [leftSample, rightSample] = await Promise.all([
        this.query(buildSampleSql("left", entry.column, sampleSize)),
        this.query(buildSampleSql("right", entry.column, sampleSize)),
      ]);
      const toValue = (value: unknown): number | string =>
        numeric ? Number(value) : formatCell(value);
      const leftValues = leftSample
        .map((row) => toValue(row.value))
        .filter((value) => (typeof value === "number" ? Number.isFinite(value) : true));
      const rightValues = rightSample
        .map((row) => toValue(row.value))
        .filter((value) => (typeof value === "number" ? Number.isFinite(value) : true));
      let psiValue: number;
      let ksValue: number | null;
      if (numeric) {
        const leftNumbers = leftValues as number[];
        const rightNumbers = rightValues as number[];
        psiValue = psi(leftNumbers, rightNumbers);
        ksValue = ksStatistic(leftNumbers, rightNumbers);
      } else {
        psiValue = categoricalPsi(leftValues as string[], rightValues as string[]);
        ksValue = null;
      }
      const rates = nullRates(
        Number(leftStats[`null_${index}`] ?? 0),
        leftRows,
        Number(rightStats[`null_${index}`] ?? 0),
        rightRows,
      );
      rows.push({
        column: entry.column,
        kind: numeric ? "numeric" : "categorical",
        psi: psiValue,
        ks: ksValue,
        leftNullRate: rates.left,
        rightNullRate: rates.right,
        nullDeltaPoints: rates.deltaPoints,
        verdict: driftVerdict(psiValue, ksValue, rates.deltaPoints),
      });
    }
    return rows;
  }

  async runSql(sql: string): Promise<DiffRow[]> {
    if (typeof sql !== "string" || sql.trim() === "") {
      throw new Error("SQL must be a non-empty string.");
    }
    return this.query(sql);
  }

  async reset(): Promise<void> {
    const database = await this.database;
    if (database) {
      await database.terminate();
    }
    this.database = null;
    this.initialization = null;
  }
}

let singleton: DuckDiffEngine | null = null;

export function getEngine(): DuckDiffEngine {
  if (singleton === null) {
    singleton = new DuckDiffEngine();
  }
  return singleton;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
