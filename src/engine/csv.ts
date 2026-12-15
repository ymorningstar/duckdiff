import { STATUS_COLUMN, formatCell } from "./sql";

export function escapeCsvValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "boolean" ? (value ? "true" : "false") : formatCell(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function serializeCsv(
  header: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines = [header.map(escapeCsvValue).join(",")];
  for (const row of rows) {
    if (row.length !== header.length) {
      throw new Error("Every row must have the same number of cells as the header.");
    }
    lines.push(row.map(escapeCsvValue).join(","));
  }
  return lines.join("\n") + "\n";
}

export function diffRowsToCsv(
  keyColumns: readonly string[],
  compareColumns: readonly string[],
  rows: readonly Record<string, unknown>[],
): string {
  const valueColumns = compareColumns.flatMap((column) => [`${column}__left`, `${column}__right`]);
  const header = [STATUS_COLUMN, ...keyColumns, ...valueColumns];
  const projected = rows.map((row) => header.map((column) => row[column]));
  return serializeCsv(header, projected);
}

export function downloadText(filename: string, contents: string, mime: string): void {
  const blob = new Blob([contents], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Firefox and Safari may not have started reading the blob yet when click()
  // returns, so keep the object URL alive briefly instead of revoking inline.
  window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function downloadCsv(filename: string, contents: string): void {
  downloadText(filename, contents, "text/csv;charset=utf-8");
}
