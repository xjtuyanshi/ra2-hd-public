/**
 * Stable ordering of mutable records. Retain source-slot indices, not record identities: pool records can be reused
 * for different objects, and equal keys must follow the NEW source order. Small changes repair the prior permutation;
 * a bounded repair budget falls back to O(n log n) when most keys change. Storage grows only with occupancy.
 */
export class IncrementalOrder<T> {
  private values: readonly T[] = [];
  private readonly indices: number[] = [];
  private readonly compareIndices = (a: number, b: number) => this.compare(this.values[a]!, this.values[b]!) || a - b;

  constructor(private readonly compare: (a: T, b: T) => number) {}

  write(values: readonly T[], out: T[]): void {
    this.values = values;
    const indices = this.indices;
    const count = values.length;
    if (indices.length !== count) {
      indices.length = count;
      for (let i = 0; i < count; i++) indices[i] = i;
      indices.sort(this.compareIndices);
    } else {
      let budget = count * 4;
      for (let i = 1; i < count; i++) {
        const next = indices[i]!;
        let j = i;
        while (j > 0 && this.compareIndices(indices[j - 1]!, next) > 0) {
          indices[j] = indices[j - 1]!;
          j--;
          if (--budget === 0) break;
        }
        indices[j] = next;
        if (budget === 0) {
          indices.sort(this.compareIndices);
          break;
        }
      }
    }
    out.length = count;
    for (let i = 0; i < count; i++) out[i] = values[indices[i]!]!;
  }
}
