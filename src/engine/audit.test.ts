import { describe, expect, it } from "vitest";
import { buildDuplicateKeySql, buildNullKeySql } from "./sql";

describe("buildDuplicateKeySql", () => {
  it("groups on every key and counts copies", () => {
    const sql = buildDuplicateKeySql("left", ["region", "sku"]);
    expect(sql).toContain('SELECT "region", "sku", COUNT(*) AS copies');
    expect(sql).toContain('FROM "left"');
    expect(sql).toContain('GROUP BY "region", "sku"');
    expect(sql).toContain("HAVING COUNT(*) > 1");
    expect(sql).toContain('ORDER BY "region", "sku"');
  });

  it("rejects empty key lists", () => {
    expect(() => buildDuplicateKeySql("left", [])).toThrow(/at least one column/);
  });
});

describe("buildNullKeySql", () => {
  it("counts rows where any key part is NULL", () => {
    expect(buildNullKeySql("right", ["region", "sku"])).toBe(
      'SELECT COUNT(*) AS null_keys FROM "right" WHERE "region" IS NULL OR "sku" IS NULL',
    );
  });

  it("quotes hostile table names", () => {
    expect(buildNullKeySql('r"; DROP TABLE x; --', ["sku"])).toContain(
      'FROM "r""; DROP TABLE x; --"',
    );
  });
});
