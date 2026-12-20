import { PNG } from 'pngjs';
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

/** Simple drawn figures in different colours. */
export function demoPortraits(): Uint8Array[] {
  return [[70, 110, 160], [150, 90, 70], [80, 140, 90], [130, 90, 150]].map(([r, g, b]) => {
    const png = new PNG({ width: 120, height: 150 });
    for (let y = 0; y < 150; y++) for (let x = 0; x < 120; x++) {
      const head = (x - 60) ** 2 + (y - 55) ** 2 < 28 ** 2;
      const body = ((x - 60) / 48) ** 2 + ((y - 150) / 55) ** 2 < 1;
      png.data.set(head || body ? [r!, g!, b!, 255] : [235, 238, 242, 255], (y * 120 + x) * 4);
    }
    return PNG.sync.write(png);
  });
}
