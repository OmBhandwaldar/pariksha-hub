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

export { seededRandom } from '../src/shared/random.ts';
