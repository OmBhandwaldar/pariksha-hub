/** Marks are whole quarter-marks (+1 = 4, −0.25 = −1), so adding 150 of them is always exact. */
const RIGHT = 4;
const WRONG = -1;

/** accept lists every correct option, e.g. "A" or "AC". A dropped question gives everyone the mark. */
export type KeyItem = { accept: string; dropped: boolean };
export type Score = { quarters: number; correct: number; wrong: number; blank: number; dropped: number };
export type Change = { question: number; answer: string; before: number; after: number; reason: string };

/** answers has one character per question: A to D, "." for blank, "*" for more than one option marked. */
const marksFor = (answer: string, key: KeyItem) =>
  key.dropped ? RIGHT : answer === '.' ? 0 : key.accept.includes(answer) ? RIGHT : WRONG;

export function scoreSheet(answers: string, key: KeyItem[]): Score {
  if (answers.length !== key.length) throw new Error(`${answers.length} answers but ${key.length} questions`);
  const score: Score = { quarters: 0, correct: 0, wrong: 0, blank: 0, dropped: 0 };
  key.forEach((item, i) => {
    const marks = marksFor(answers[i]!, item);
    score.quarters += marks;
    if (item.dropped) score.dropped++;
    else if (marks === RIGHT) score.correct++;
    else if (marks === WRONG) score.wrong++;
    else score.blank++;
  });
  return score;
}

const options = (key: KeyItem) => key.accept.split('').join(' or ');

/** Why a candidate's marks differ between two keys, question by question. */
export function whatChanged(answers: string, before: KeyItem[], after: KeyItem[]): Change[] {
  return after.flatMap((now, i) => {
    const was = before[i]!;
    const answer = answers[i]!;
    const [a, b] = [marksFor(answer, was), marksFor(answer, now)];
    if (a === b) return [];
    const reason = now.dropped ? 'The question was dropped, so everyone gets the mark'
      : was.dropped ? `The question was restored, with the correct answer ${options(now)}`
        : `The correct answer changed from ${options(was)} to ${options(now)}`;
    return [{ question: i + 1, answer, before: a, after: b, reason }];
  });
}
