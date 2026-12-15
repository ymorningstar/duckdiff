/** Pure distribution-drift math. No DOM, no DuckDB; every function is unit-tested. */

export type DriftVerdict = "stable" | "watch" | "shift";
export type ColumnKind = "numeric" | "categorical";

export interface DriftRow {
  column: string;
  kind: ColumnKind;
  psi: number;
  ks: number | null;
  leftNullRate: number;
  rightNullRate: number;
  nullDeltaPoints: number;
  verdict: DriftVerdict;
}

const EPSILON = 1e-6;

/** DuckDB reports types such as INTEGER, BIGINT, DECIMAL(18,2), DOUBLE, UBIGINT. */
export function isNumericType(type: string): boolean {
  return /(INT|DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC|HUGEINT)/i.test(type);
}

function sortedCopy(values: readonly number[]): Float64Array {
  const array = Float64Array.from(values);
  array.sort();
  return array;
}

function quantileEdges(values: readonly number[], bins: number): number[] {
  if (bins < 2) return [];
  const sorted = sortedCopy(values).filter((value) => Number.isFinite(value));
  if (sorted.length === 0) return [];
  const edges: number[] = [];
  for (let index = 1; index < bins; index += 1) {
    const position = Math.floor((sorted.length * index) / bins);
    const value = sorted[Math.min(position, sorted.length - 1)]!;
    if (edges.length === 0 || value > edges[edges.length - 1]!) {
      edges.push(value);
    }
  }
  return edges;
}

function binIndex(value: number, edges: readonly number[]): number {
  let low = 0;
  let high = edges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (value <= edges[middle]!) high = middle;
    else low = middle + 1;
  }
  return low;
}

function proportions(values: readonly number[], edges: readonly number[]): number[] {
  const counts = new Array<number>(edges.length + 1).fill(0);
  for (const value of values) {
    if (Number.isFinite(value)) counts[binIndex(value, edges)]! += 1;
  }
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return counts.map(() => 0);
  return counts.map((count) => count / total);
}

/**
 * Population Stability Index. Bin edges come from the baseline (left) sample; the
 * compared (right) sample is bucketed with those same edges. Identical distributions
 * give 0, a moderate shift lands near 0.1-0.25, and a large shift exceeds 0.25.
 */
export function psi(left: readonly number[], right: readonly number[], bins = 10): number {
  const finiteLeft = left.filter((value) => Number.isFinite(value));
  const finiteRight = right.filter((value) => Number.isFinite(value));
  if (finiteLeft.length === 0 || finiteRight.length === 0) return 0;
  if (new Set(finiteLeft).size < 2) {
    const only = finiteLeft[0]!;
    return finiteRight.every((value) => value === only) ? 0 : 10;
  }
  const edges = quantileEdges(finiteLeft, bins);
  if (edges.length === 0) return 0;
  const baseline = proportions(finiteLeft, edges);
  const candidate = proportions(finiteRight, edges);
  let total = 0;
  for (let index = 0; index < baseline.length; index += 1) {
    const base = Math.max(baseline[index]!, EPSILON);
    const next = Math.max(candidate[index]!, EPSILON);
    total += (next - base) * Math.log(next / base);
  }
  return total;
}

/** Two-sample Kolmogorov-Smirnov statistic (maximum CDF gap, 0..1). */
export function ksStatistic(left: readonly number[], right: readonly number[]): number {
  const a = sortedCopy(left.filter((value) => Number.isFinite(value)));
  const b = sortedCopy(right.filter((value) => Number.isFinite(value)));
  if (a.length === 0 || b.length === 0) return 0;
  let indexA = 0;
  let indexB = 0;
  let gap = 0;
  while (indexA < a.length || indexB < b.length) {
    const valueA = indexA < a.length ? a[indexA]! : Infinity;
    const valueB = indexB < b.length ? b[indexB]! : Infinity;
    const next = Math.min(valueA, valueB);
    while (indexA < a.length && a[indexA]! <= next) indexA += 1;
    while (indexB < b.length && b[indexB]! <= next) indexB += 1;
    gap = Math.max(gap, Math.abs(indexA / a.length - indexB / b.length));
  }
  return gap;
}

/** PSI over categorical frequencies, with the top categories plus an "other" bucket. */
export function categoricalPsi(
  left: readonly string[],
  right: readonly string[],
  maxCategories = 20,
): number {
  if (left.length === 0 || right.length === 0) return 0;
  const leftCounts = new Map<string, number>();
  const rightCounts = new Map<string, number>();
  for (const value of left) leftCounts.set(value, (leftCounts.get(value) ?? 0) + 1);
  for (const value of right) rightCounts.set(value, (rightCounts.get(value) ?? 0) + 1);
  const combined = new Map<string, number>();
  for (const [value, count] of leftCounts) combined.set(value, count);
  for (const [value, count] of rightCounts) {
    combined.set(value, (combined.get(value) ?? 0) + count);
  }
  const categories = [...combined.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxCategories)
    .map(([value]) => value);
  const share = (counts: Map<string, number>, total: number, value: string): number => {
    if (value === "\u0000other") {
      const named = categories.reduce((sum, category) => sum + (counts.get(category) ?? 0), 0);
      return (total - named) / total;
    }
    return (counts.get(value) ?? 0) / total;
  };
  let total = 0;
  for (const category of [...categories, "\u0000other"]) {
    const base = Math.max(share(leftCounts, left.length, category), EPSILON);
    const next = Math.max(share(rightCounts, right.length, category), EPSILON);
    total += (next - base) * Math.log(next / base);
  }
  return total;
}

export function nullRates(
  leftNulls: number,
  leftRows: number,
  rightNulls: number,
  rightRows: number,
): { left: number; right: number; deltaPoints: number } {
  const left = leftRows > 0 ? leftNulls / leftRows : 0;
  const right = rightRows > 0 ? rightNulls / rightRows : 0;
  return { left, right, deltaPoints: (right - left) * 100 };
}

const RANK: Record<DriftVerdict, number> = { stable: 0, watch: 1, shift: 2 };

function worst(a: DriftVerdict, b: DriftVerdict): DriftVerdict {
  return RANK[a] >= RANK[b] ? a : b;
}

/** A single verdict combines PSI, KS, and the absolute null-rate movement. */
export function driftVerdict(psiValue: number, ksValue: number | null, nullDeltaPoints: number): DriftVerdict {
  let verdict: DriftVerdict = psiValue >= 0.25 ? "shift" : psiValue >= 0.1 ? "watch" : "stable";
  if (ksValue !== null) {
    verdict = worst(verdict, ksValue >= 0.5 ? "shift" : ksValue >= 0.2 ? "watch" : "stable");
  }
  const movement = Math.abs(nullDeltaPoints);
  verdict = worst(verdict, movement >= 15 ? "shift" : movement >= 5 ? "watch" : "stable");
  return verdict;
}
