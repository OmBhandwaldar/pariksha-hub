export type ScenarioContext = {
  seed: number;
  scale: number;
  /** Seeded random numbers: the same seed gives the same run. */
  random: () => number;
  step: (text: string) => void;
  check: (text: string, ok: boolean, detail?: unknown) => void;
};
export type Scenario = {
  id: string;
  title: string;
  /** Returns the exams it created, so the invariant checker knows what to inspect. */
  run: (ctx: ScenarioContext) => Promise<{ examIds: string[] }>;
};

/** mulberry32: small, fast and repeatable. */
export function seededRandom(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
