import { Decimal } from 'decimal.js';

/** Enough digits that rounding to 2 places never depends on floating-point noise. */
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export const NORMALISATION_METHOD = 'shift-to-overall-population-sd-v1';

export type Scored = { id: string; shift: number; quarters: number; wrong: number; dob: string; number: number };
export type ShiftStats = { count: number; mean: string; sd: string };
/** Saved with every revision: these numbers alone are enough to recompute any candidate's marks. */
export type Parameters = { method: string; overall: ShiftStats; shifts: Record<number, ShiftStats> };

function stats(quarters: number[]): ShiftStats {
  // Whole-number sums are exact. Population SD, because we have every candidate, not a sample.
  let sum = 0n, squares = 0n;
  for (const q of quarters) { sum += BigInt(q); squares += BigInt(q) * BigInt(q); }
  const n = new D(quarters.length);
  const mean = new D(sum.toString()).div(n);
  const variance = new D((BigInt(quarters.length) * squares - sum * sum).toString()).div(n.mul(n));
  return { count: quarters.length, mean: mean.div(4).toString(), sd: variance.sqrt().div(4).toString() };
}

export function measure(scored: Scored[]): Parameters {
  const byShift = new Map<number, number[]>();
  for (const s of scored) {
    const list = byShift.get(s.shift);
    if (list) list.push(s.quarters); else byShift.set(s.shift, [s.quarters]);
  }
  return {
    method: NORMALISATION_METHOD, overall: stats(scored.map((s) => s.quarters)),
    shifts: Object.fromEntries([...byShift].sort(([a], [b]) => a - b).map(([shift, list]) => [shift, stats(list)])),
  };
}

/** normalised = (raw − shift mean) ÷ shift SD × overall SD + overall mean, rounded half up to 2 places. */
export function applyParameters(scored: Scored[], p: Parameters): Map<string, string> {
  const overallMean = new D(p.overall.mean);
  const overallSd = new D(p.overall.sd);
  // Few distinct raw marks exist per shift, so each is worked out once.
  const known = new Map<string, string>();
  return new Map(scored.map((s) => {
    const key = `${s.shift}:${s.quarters}`;
    let marks = known.get(key);
    if (marks === undefined) {
      const shift = p.shifts[s.shift];
      if (!shift) throw new Error(`no normalisation for shift ${s.shift}`);
      // Everyone in the shift scored the same: each sits exactly at the mean.
      const value = new D(shift.sd).isZero() ? overallMean : new D(s.quarters).div(4).minus(shift.mean).div(shift.sd).mul(overallSd).plus(overallMean);
      marks = value.toDecimalPlaces(2).plus(0).toFixed(2).replace(/^-0\.00$/, '0.00');
      known.set(key, marks);
    }
    return [s.id, marks];
  }));
}

export function normalise(scored: Scored[]) {
  const parameters = measure(scored);
  return { parameters, marks: applyParameters(scored, parameters) };
}

/** Merit order. The application number settles a full tie, so the order is always the same. */
export function rank(scored: Scored[], marks: Map<string, string>) {
  const hundredths = new Map(scored.map((s) => [s.id, Math.round(Number(marks.get(s.id)) * 100)]));
  return scored.toSorted((a, b) => hundredths.get(b.id)! - hundredths.get(a.id)! || a.wrong - b.wrong
    || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || a.number - b.number)
    .map((s, i) => ({ ...s, marks: marks.get(s.id)!, rank: i + 1 }));
}

/** In merit order, each candidate gets the first of their chosen posts that still has a vacancy. */
export function select(inMeritOrder: { id: string; posts: string[] }[], posts: { code: string; vacancies: number }[]): Map<string, string> {
  const left = new Map(posts.map((p) => [p.code, p.vacancies]));
  const selected = new Map<string, string>();
  for (const { id, posts: wanted } of inMeritOrder) {
    const post = wanted.find((code) => (left.get(code) ?? 0) > 0);
    if (post) { left.set(post, left.get(post)! - 1); selected.set(id, post); }
  }
  return selected;
}
