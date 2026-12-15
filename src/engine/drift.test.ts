import { describe, expect, it } from "vitest";
import {
  categoricalPsi,
  driftVerdict,
  isNumericType,
  ksStatistic,
  nullRates,
  psi,
} from "./drift";

function range(start: number, stop: number): number[] {
  return Array.from({ length: stop - start }, (_, index) => start + index);
}

describe("isNumericType", () => {
  it("recognises DuckDB numeric types", () => {
    for (const type of ["INTEGER", "BIGINT", "UBIGINT", "HUGEINT", "DOUBLE", "FLOAT", "REAL", "DECIMAL(18,2)", "NUMERIC"]) {
      expect(isNumericType(type)).toBe(true);
    }
  });

  it("rejects text, dates, and booleans", () => {
    for (const type of ["VARCHAR", "BOOLEAN", "DATE", "TIMESTAMP", "BLOB"]) {
      expect(isNumericType(type)).toBe(false);
    }
  });
});

describe("psi", () => {
  it("is zero for identical distributions", () => {
    expect(psi(range(0, 100), range(0, 100))).toBeCloseTo(0, 10);
  });

  it("grows with a shifted distribution", () => {
    const shifted = psi(range(0, 100), range(50, 150));
    expect(shifted).toBeGreaterThan(0.25);
  });

  it("honours bin count", () => {
    const few = psi(range(0, 200), range(20, 220), 5);
    const many = psi(range(0, 200), range(20, 220), 20);
    expect(few).toBeGreaterThan(0);
    expect(many).toBeGreaterThan(0);
    expect(few).not.toBe(many);
  });

  it("flags a constant-vs-different-constant shift", () => {
    expect(psi([5, 5, 5], [5, 5, 5])).toBe(0);
    expect(psi([5, 5, 5], [9, 9, 9])).toBe(10);
  });

  it("returns zero when either side is empty", () => {
    expect(psi([], [1, 2])).toBe(0);
    expect(psi([1, 2], [])).toBe(0);
  });

  it("ignores non-finite values", () => {
    expect(psi([1, 2, NaN, Infinity], [1, 2, 3])).toBeGreaterThanOrEqual(0);
  });
});

describe("ksStatistic", () => {
  it("is zero for identical samples", () => {
    expect(ksStatistic([1, 2, 3], [1, 2, 3])).toBe(0);
  });

  it("is one for fully separated samples", () => {
    expect(ksStatistic([1, 2, 3], [10, 11, 12])).toBe(1);
  });

  it("matches a hand-computed overlap", () => {
    // CDFs differ by 1/3 at every step except the last point.
    expect(ksStatistic([1, 2, 3], [2, 3, 4])).toBeCloseTo(1 / 3, 10);
  });

  it("handles empty input", () => {
    expect(ksStatistic([], [1])).toBe(0);
  });
});

describe("categoricalPsi", () => {
  it("is zero for identical category mixes", () => {
    expect(categoricalPsi(["a", "b", "a"], ["b", "a", "a"])).toBeCloseTo(0, 10);
  });

  it("is large when categories swap completely", () => {
    expect(categoricalPsi(["a", "a", "a", "a"], ["b", "b", "b", "b"])).toBeGreaterThan(1);
  });

  it("folds long tails into an other bucket", () => {
    const left = ["a", "a", "t1", "t2", "t3", "t4"];
    const right = ["a", "a", "t1", "t2", "t3", "t4"];
    expect(categoricalPsi(left, right, 3)).toBeCloseTo(0, 10);
  });

  it("returns zero when either side is empty", () => {
    expect(categoricalPsi([], ["a"])).toBe(0);
  });
});

describe("nullRates", () => {
  it("computes shares and percentage-point movement", () => {
    const rates = nullRates(5, 100, 15, 100);
    expect(rates.left).toBeCloseTo(0.05);
    expect(rates.right).toBeCloseTo(0.15);
    expect(rates.deltaPoints).toBeCloseTo(10);
  });

  it("protects against zero-row tables", () => {
    expect(nullRates(0, 0, 3, 0)).toEqual({ left: 0, right: 0, deltaPoints: 0 });
  });
});

describe("driftVerdict", () => {
  it("combines PSI, KS, and null movement, keeping the worst signal", () => {
    expect(driftVerdict(0.02, 0.05, 1)).toBe("stable");
    expect(driftVerdict(0.12, 0.05, 1)).toBe("watch");
    expect(driftVerdict(0.3, 0.1, 0)).toBe("shift");
    expect(driftVerdict(0.02, 0.25, 0)).toBe("watch");
    expect(driftVerdict(0.02, 0.6, 0)).toBe("shift");
    expect(driftVerdict(0.02, 0.05, 6)).toBe("watch");
    expect(driftVerdict(0.02, 0.05, -16)).toBe("shift");
    expect(driftVerdict(0.02, null, 6)).toBe("watch");
  });
});
