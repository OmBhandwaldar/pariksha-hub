import { seededRandom } from '../../shared/random.ts';
import type { Form } from './domain.ts';

const FIRST = ['Asha', 'Ravi', 'Meena', 'Imran', 'Divya', 'Kiran', 'Joseph', 'Lata', 'Arjun', 'Fatima', 'Nikhil', 'Sunita'];
const LAST = ['Demo', 'Sample', 'Example', 'Test', 'Mock', 'Trial'];

/** Made-up applicants for demos and scenarios. The same seed gives the same people. */
export function demoForms(options: { count: number; seed: number; districts: number; posts: number; needShare: number; waived: boolean }): Form[] {
  const random = seededRandom(options.seed);
  const pick = (n: number) => Math.floor(random() * n);
  return Array.from({ length: options.count }, (_, i) => {
    const districts = new Set<string>();
    while (districts.size < 3) districts.add(`D${String(pick(options.districts) + 1).padStart(2, '0')}`);
    const posts = new Set<string>();
    while (posts.size < Math.min(3, options.posts)) posts.add(`P${pick(options.posts) + 1}`);
    const hasNeed = random() < options.needShare;
    return {
      name: `${FIRST[pick(FIRST.length)]} ${LAST[pick(LAST.length)]}`,
      dob: `${1988 + pick(16)}-${String(pick(12) + 1).padStart(2, '0')}-${String(pick(28) + 1).padStart(2, '0')}`,
      phone: String(9_000_000_000 + pick(999_999_999)),
      idNumber: `DEMO-${options.seed}-${i}`,
      waiver: hasNeed ? 'disability' : options.waived ? 'economic' : 'none',
      need: hasNeed ? (random() < 0.3 ? 'scribe' : 'ground_floor') : 'none',
      districts: [...districts], posts: [...posts],
    };
  });
}
