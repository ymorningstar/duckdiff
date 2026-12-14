import { describe, expect, it } from "vitest";
import { diffRowsToCsv, escapeCsvValue, serializeCsv } from "./csv";

describe("escapeCsvValue", () => {
  it("leaves plain values alone", () => {
    expect(escapeCsvValue("SKU-1001")).toBe("SKU-1001");
    expect(escapeCsvValue(4.25)).toBe("4.25");
    expect(escapeCsvValue(true)).toBe("true");
  });

  it("renders nulls as empty cells", () => {
    expect(escapeCsvValue(null)).toBe("");
    expect(escapeCsvValue(undefined)).toBe("");
  });

  it("quotes commas, quotes, and newlines", () => {
    expect(escapeCsvValue("bracket, steel")).toBe('"bracket, steel"');
    expect(escapeCsvValue('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvValue("line\nbreak")).toBe('"line\nbreak"');
    expect(escapeCsvValue("carriage\rreturn")).toBe('"carriage\rreturn"');
  });
});

describe("serializeCsv", () => {
  it("writes a header and rows with a trailing newline", () => {
    const csv = serializeCsv(["sku", "price"], [["A-1", 4.5], ["B,2", null]]);
    expect(csv).toBe('sku,price\nA-1,4.5\n"B,2",\n');
  });

  it("rejects ragged rows", () => {
    expect(() => serializeCsv(["a", "b"], [["only-one"]])).toThrow(/same number of cells/);
  });
});

describe("diffRowsToCsv", () => {
  it("exports status, keys, and both sides of compared columns", () => {
    const rows = [
      {
        __status: "changed",
        sku: "SKU-1",
        unit_cost__left: 4.25,
        unit_cost__right: 4.6,
      },
      {
        __status: "added",
        sku: "SKU-2",
        unit_cost__left: null,
        unit_cost__right: 0.55,
      },
    ];
    const csv = diffRowsToCsv(["sku"], ["unit_cost"], rows);
    expect(csv).toBe(
      "__status,sku,unit_cost__left,unit_cost__right\n" +
        "changed,SKU-1,4.25,4.6\n" +
        "added,SKU-2,,0.55\n",
    );
  });
});
