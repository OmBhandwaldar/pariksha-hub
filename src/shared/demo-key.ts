import { seededRandom } from './random.ts';

/** A made-up answer key for demos: the same seed and shift always give the same 150 answers. */
export function demoKey(seed: number, shift: number): string[] {
  const random = seededRandom(seed * 31 + shift);
  return Array.from({ length: 150 }, () => 'ABCD'[Math.floor(random() * 4)]!);
}

/** A made-up candidate's answers. Ability varies by person, and later shifts are slightly harder. */
export function demoAnswers(seed: number, shift: number, roll: number): string {
  const random = seededRandom(seed ^ Math.imul(roll, 2654435761));
  const ability = 0.3 + random() * 0.55 - shift * 0.04;
  return demoKey(seed, shift).map((correct) => {
    const r = random();
    if (r < ability) return correct;
    if (r < ability + 0.12) return '.';
    return r > 0.998 ? '*' : 'ABCD'['ABCD'.indexOf(correct) + 1 + Math.floor(random() * 3) & 3]!;
  }).join('');
}
