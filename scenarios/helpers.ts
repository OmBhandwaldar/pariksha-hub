import { randomUUID } from 'node:crypto';
import { now, post } from './client.ts';

const DAY = 86_400_000;
export async function createExam(name: string) {
  const start = (await now()).getTime();
  const exam = await post('/api/applications/exams', {
    name: `${name} ${randomUUID().slice(0, 8)}`, applyBy: new Date(start + 10 * DAY).toISOString(), payBy: new Date(start + 12 * DAY).toISOString(),
  }, { as: 'controller' });
  return exam.id as string;
}

export const applicantForm = (over: object = {}) => ({
  name: 'Asha Demo', dob: '1998-04-12', phone: '9000000001', idNumber: `RUN-${randomUUID()}`, waiver: 'none', need: 'none',
  districts: ['D01', 'D02', 'D03'], posts: ['P1', 'P2'], ...over,
});
export const apply = (examId: string, over: object = {}): Promise<{ id: string; applicationNo: string; token: string }> =>
  post(`/api/applications/exams/${examId}/applications`, applicantForm(over));
