import { describe, expect, it } from "vitest";
import {
  PRESENCE_COLUMN,
  STATUS_COLUMN,
  buildDiffSql,
  formatCell,
  planComparison,
  quoteIdentifier,
  suggestKeyColumns,
  summarizeRows,
} from "./sql";

describe("quoteIdentifier", () => {
  it("wraps plain names", () => {
    expect(quoteIdentifier("sku")).toBe('"sku"');
  });

  it("doubles embedded quotes", () => {
    expect(quoteIdentifier('weird"name')).toBe('"weird""name"');
  });

  it("keeps spaces and punctuation inert", () => {
    expect(quoteIdentifier("unit cost (EUR)")).toBe('"unit cost (EUR)"');
  });

  it("rejects empty names and NUL bytes", () => {
    expect(() => quoteIdentifier("")).toThrow(/non-empty/);
    expect(() => quoteIdentifier("   ")).toThrow(/non-empty/);
    expect(() => quoteIdentifier("bad\u0000name")).toThrow(/NUL/);
  });
});

describe("planComparison", () => {
  it("splits common, left-only, and right-only columns", () => {
    const plan = planComparison(
      ["sku", "product", "unit_cost"],
      ["sku", "product", "unit_cost", "active"],
      ["sku"],
    );
    expect(plan.commonColumns).toEqual(["sku", "product", "unit_cost"]);
    expect(plan.compareColumns).toEqual(["product", "unit_cost"]);
    expect(plan.leftOnly).toEqual([]);
    expect(plan.rightOnly).toEqual(["active"]);
  });

  it("supports composite keys", () => {
    const plan = planComparison(
      ["region", "sku", "price"],
      ["region", "sku", "price"],
      ["region", "sku"],
    );
    expect(plan.keyColumns).toEqual(["region", "sku"]);
    expect(plan.compareColumns).toEqual(["price"]);
  });

  it("allows a key-only comparison", () => {
    const plan = planComparison(["sku"], ["sku"], ["sku"]);
    expect(plan.compareColumns).toEqual([]);
  });

  it("rejects missing, empty, and duplicate keys", () => {
    expect(() => planComparison(["sku"], ["sku"], [])).toThrow(/at least one key/);
    expect(() => planComparison(["sku"], ["sku"], ["id"])).toThrow(/missing from the left/);
    expect(() => planComparison(["sku"], ["id"], ["id"])).toThrow(/missing from the left/);
    expect(() => planComparison(["sku"], ["sku"], ["sku", "sku"])).toThrow(/more than once/);
    expect(() => planComparison(["sku"], ["sku"], [""])).toThrow(/empty column/);
  });

  it("rejects reserved and duplicate columns in a schema", () => {
    expect(() => planComparison([PRESENCE_COLUMN], [PRESENCE_COLUMN], [PRESENCE_COLUMN])).toThrow(
      /reserved/,
    );
    expect(() => planComparison([STATUS_COLUMN], [STATUS_COLUMN], [STATUS_COLUMN])).toThrow(
      /reserved/,
    );
    expect(() => planComparison(["sku", "sku"], ["sku"], ["sku"])).toThrow(/repeats column/);
  });
});

describe("suggestKeyColumns", () => {
  it("prefers known identifiers", () => {
    expect(suggestKeyColumns(["product", "sku", "cost"])).toEqual(["sku"]);
    expect(suggestKeyColumns(["name", "email"])).toEqual(["email"]);
    expect(suggestKeyColumns(["order_id", "sku"])).toEqual(["sku"]);
  });

  it("falls back to the first shared column", () => {
    expect(suggestKeyColumns(["region", "store"])).toEqual(["region"]);
    expect(suggestKeyColumns([])).toEqual([]);
  });
});

describe("buildDiffSql", () => {
  const request = {
    leftTable: "left",
    rightTable: "right",
    keyColumns: ["sku"],
    compareColumns: ["product", "unit_cost"],
  };

  it("builds a null-safe full outer diff", () => {
    const sql = buildDiffSql(request);
    expect(sql).toContain('SELECT *, 1 AS "__duckdiff_present" FROM "left"');
    expect(sql).toContain('SELECT *, 1 AS "__duckdiff_present" FROM "right"');
    expect(sql).toContain("IS NOT DISTINCT FROM");
    expect(sql).toContain("IS DISTINCT FROM");
    expect(sql).toContain(`END AS "${STATUS_COLUMN}"`);
    expect(sql).toContain("'added'");
    expect(sql).toContain("'removed'");
    expect(sql).toContain("'changed'");
    expect(sql).toContain('COALESCE(l."sku", r."sku") AS "sku"');
    expect(sql).toContain('l."unit_cost" AS "unit_cost__left"');
    expect(sql).toContain('r."unit_cost" AS "unit_cost__right"');
    expect(sql).toContain('ORDER BY "sku"');
  });

  it("joins on every composite key", () => {
    const sql = buildDiffSql({ ...request, keyColumns: ["region", "sku"] });
    expect(sql).toContain('l."region" IS NOT DISTINCT FROM k."region"');
    expect(sql).toContain('r."sku" IS NOT DISTINCT FROM k."sku"');
    expect(sql).toContain('ORDER BY "region", "sku"');
    expect(sql).toContain('SELECT "region" FROM l');
    expect(sql).toContain('SELECT "region" FROM r');
    expect(sql).toContain('SELECT "sku" FROM r');
  });

  it("omits change detection when no columns are compared", () => {
    const sql = buildDiffSql({ ...request, compareColumns: [] });
    expect(sql).not.toContain("IS DISTINCT FROM r.");
    expect(sql).not.toContain("__left");
  });

  it("quotes hostile identifiers instead of concatenating them", () => {
    const sql = buildDiffSql({
      ...request,
      keyColumns: ['sku"; DROP TABLE left; --'],
      compareColumns: ['a"b'],
    });
    expect(sql).toContain('"sku""; DROP TABLE left; --"');
    expect(sql).toContain('"a""b__left"');
  });

  it("rejects overlapping key and compare columns", () => {
    expect(() =>
      buildDiffSql({ ...request, compareColumns: ["sku"] }),
    ).toThrow(/both a key and a compared column/);
  });

  it("rejects duplicate compare columns", () => {
    expect(() =>
      buildDiffSql({ ...request, compareColumns: ["product", "product"] }),
    ).toThrow(/more than once/);
  });
});

describe("summarizeRows", () => {
  it("counts statuses and ignores unknown rows", () => {
    expect(
      summarizeRows([
        { __status: "added" },
        { __status: "removed" },
        { __status: "changed" },
        { __status: "changed" },
        {},
      ]),
    ).toEqual({ added: 1, removed: 1, changed: 2, total: 5 });
  });
});

describe("formatCell", () => {
  it("renders null, booleans, bigints, and dates predictably", () => {
    expect(formatCell(null)).toBe("NULL");
    expect(formatCell(undefined)).toBe("NULL");
    expect(formatCell(false)).toBe("false");
    expect(formatCell(12n)).toBe("12");
    expect(formatCell(new Date("2026-01-02T03:04:05Z"))).toBe("2026-01-02T03:04:05.000Z");
    expect(formatCell("SKU-1")).toBe("SKU-1");
    expect(formatCell(4.5)).toBe("4.5");
  });
});
