import { PNG } from 'pngjs';

/**
 * A generated answer sheet: a grid of cells, 32 rows of 20. Rows 0-1 hold the roll number and shift in
 * binary with a check value. Rows 2-31 hold questions, five per row with four bubbles each.
 * This is not a scanner-grade reader: tilted or smudged photographs of paper are out of scope.
 */
const CELL = 8;
const COLUMNS = 20;
const QUESTIONS = 150;
const ROWS = 2 + QUESTIONS / 5;
const BITS = { roll: 30, shift: 4, check: 6 };
export type SheetContent = { roll: number; shift: number; answers: string };

/** Readable as an image, but the marks are unclear. */
export class UnreadableSheet extends Error {}
/** Not a usable image at all. */
export class CorruptSheet extends Error {}

const checkValue = (roll: number, shift: number) => (roll * 7 + shift * 13) % 64;
const toBits = (value: number, size: number) => value.toString(2).padStart(size, '0');

export function drawSheet(content: SheetContent, { faint = false } = {}): Uint8Array {
  const { roll, shift, answers } = content;
  const png = new PNG({ width: COLUMNS * CELL, height: ROWS * CELL, colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 });
  const pixels = Buffer.alloc(png.width * png.height, 255);
  const mark = faint ? 150 : 20;
  const fill = (row: number, column: number) => {
    for (let y = 1; y < CELL - 1; y++) pixels.fill(mark, (row * CELL + y) * png.width + column * CELL + 1, (row * CELL + y) * png.width + (column + 1) * CELL - 1);
  };
  const header = toBits(roll, BITS.roll) + toBits(shift, BITS.shift) + toBits(checkValue(roll, shift), BITS.check);
  [...header].forEach((bit, i) => { if (bit === '1') fill(Math.floor(i / COLUMNS), i % COLUMNS); });
  for (let q = 0; q < answers.length; q++) {
    const row = 2 + Math.floor(q / 5);
    const first = (q % 5) * 4;
    const marked = answers[q] === '*' ? [0, 1] : answers[q] === '.' ? [] : ['ABCD'.indexOf(answers[q]!)];
    for (const option of marked) fill(row, first + option);
  }
  png.data = pixels;
  return PNG.sync.write(png, { colorType: 0, inputColorType: 0, inputHasAlpha: false });
}

export function readSheet(image: Uint8Array): SheetContent {
  let png: PNG;
  try { png = PNG.sync.read(Buffer.from(image)); } catch { throw new CorruptSheet('The image file is corrupt'); }
  if (png.width !== COLUMNS * CELL || png.height !== ROWS * CELL) throw new CorruptSheet('The image is corrupt or not an answer sheet');

  /** Average darkness in the middle of a cell: clearly dark, clearly white, or unclear. */
  const isMarked = (row: number, column: number): boolean => {
    let total = 0;
    for (let y = 2; y < CELL - 2; y++) for (let x = 2; x < CELL - 2; x++) total += png.data[((row * CELL + y) * png.width + column * CELL + x) * 4]!;
    const average = total / (CELL - 4) ** 2;
    if (average < 90) return true;
    if (average > 200) return false;
    throw new UnreadableSheet('Some marks are too faint to read');
  };
  let header = '';
  for (let i = 0; i < BITS.roll + BITS.shift + BITS.check; i++) header += isMarked(Math.floor(i / COLUMNS), i % COLUMNS) ? '1' : '0';
  const roll = parseInt(header.slice(0, BITS.roll), 2);
  const shift = parseInt(header.slice(BITS.roll, BITS.roll + BITS.shift), 2);
  if (parseInt(header.slice(BITS.roll + BITS.shift), 2) !== checkValue(roll, shift)) throw new UnreadableSheet('The roll number cannot be read');

  let answers = '';
  for (let q = 0; q < QUESTIONS; q++) {
    const marked = [0, 1, 2, 3].filter((option) => isMarked(2 + Math.floor(q / 5), (q % 5) * 4 + option));
    answers += marked.length === 0 ? '.' : marked.length > 1 ? '*' : 'ABCD'[marked[0]!];
  }
  return { roll, shift, answers };
}
