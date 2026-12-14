import * as duckdb from "@duckdb/duckdb-wasm";
import mvpWasmUrl from "@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url";
import mvpWorkerUrl from "@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url";
import {
  buildDiffSql,
  buildDuplicateKeySql,
  buildNullKeySql,
  quoteIdentifier,
  type DiffRequest,
  type KeyAudit,
  type RowStatus,
} from "./sql";

export const MAX_CSV_BYTES = 64 * 1024 * 1024;

export interface SnapshotInfo {
  columns: string[];
  types: Record<string, string>;
  rowCount: number;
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

  async loadSnapshot(alias: "left" | "right", csv: string): Promise<SnapshotInfo> {
    if (csv.length > MAX_CSV_BYTES) {
      throw new Error(`CSV exceeds the ${MAX_CSV_BYTES / (1024 * 1024)} MB limit.`);
    }
    const database = await this.getDatabase();
    const safeAlias = alias === "left" ? "left" : "right";
    const previousFile = this.files[safeAlias];
    const fileName = `duckdiff-${safeAlias}-${this.revision}.csv`;
    this.revision += 1;
    await database.registerFileText(fileName, csv);
    const connection = await database.connect();
    try {
      await connection.query(
        `CREATE OR REPLACE VIEW ${quoteIdentifier(safeAlias)} AS ` +
          `SELECT * FROM read_csv_auto('${fileName}', header = true, sample_size = 20480)`,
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
      return { columns, types, rowCount };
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
