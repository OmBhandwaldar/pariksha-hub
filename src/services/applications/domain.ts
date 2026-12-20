import { createHmac, randomUUID } from 'node:crypto';
import { and, eq, gt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { HttpError } from '../../shared/auth.ts';
import { config } from '../../shared/config.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { emit } from '../../shared/outbox.ts';
import { applications, exams } from './schema.ts';

export const formSchema = z.object({
  name: z.string().trim().min(2).max(100),
  dob: z.iso.date(),
  phone: z.string().regex(/^\d{10}$/),
  idNumber: z.string().min(6).max(40),
  waiver: z.enum(['none', 'disability', 'economic', 'ex_service']),
  need: z.enum(['none', 'ground_floor', 'scribe']),
  districts: z.array(z.string().regex(/^D\d{2}$/)).length(3).refine((d) => new Set(d).size === 3, 'choose three different districts'),
  /** Posts in order of preference. */
  posts: z.array(z.string().max(20)).min(1).max(20).refine((p) => new Set(p).size === p.length, 'choose each post once'),
});
export type Form = z.infer<typeof formSchema>;
type Application = typeof applications.$inferSelect;
export type PhotoStore = { put(key: string, body: Uint8Array, type: string): Promise<unknown>; link(key: string): Promise<string> };

/** "ID 1234-5678" and "id12345678" are the same person. */
const hashId = (idNumber: string) =>
  createHmac('sha256', config.idHashSecret).update(idNumber.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

export const formatNumber = (n: number) => `SRB${n}`;
export const parseNumber = (text: string) => Number(/^SRB(\d{6,15})$/.exec(text.trim().toUpperCase())?.[1] ?? NaN);

export class Applications {
  #db: Db; #photos: PhotoStore; #now: () => Date;
  constructor(db: Db, photos: PhotoStore, now: () => Date) { this.#db = db; this.#photos = photos; this.#now = now; }

  async createExam(input: { name: string; feePaise: number; applyBy: Date; payBy: Date }) {
    const [exam] = await this.#db.insert(exams).values({ id: randomUUID(), ...input }).returning();
    return exam!;
  }

  async submit(examId: string, forms: Form[], photoKeys: string[] = []): Promise<Application[]> {
    return this.#db.transaction(async (tx) => {
      const [exam] = await tx.select().from(exams).where(eq(exams.id, examId));
      if (!exam) throw new HttpError(404, 'not_found', 'No such exam');
      const now = this.#now();
      if (now > exam.applyBy) throw new HttpError(409, 'applications_closed', 'Applications have closed');
      const saved = await tx.insert(applications).values(forms.map(({ idNumber, ...form }, i) => ({
        id: randomUUID(), examId, number: sql`nextval('application_numbers')`, ...form, idHash: hashId(idNumber),
        status: form.waiver === 'none' ? 'payment_pending' as const : 'confirmed' as const, submittedAt: now,
        ...(photoKeys.length ? { photoKey: photoKeys[i % photoKeys.length], photoVersion: 1 } : {}),
      }))).onConflictDoNothing({ target: [applications.examId, applications.idHash] }).returning();
      if (forms.length === 1 && saved.length === 0) throw new HttpError(409, 'already_applied', 'This ID has already been used to apply');
      await emit(tx, ...saved.map((a) => ({
        type: 'ApplicationSubmitted', aggregateId: a.id, aggregateVersion: 1, occurredAt: now,
        data: { examId, applicationId: a.id, amountPaise: exam.feePaise, waived: a.waiver !== 'none', payBy: exam.payBy.toISOString() },
      })));
      await this.#announceConfirmed(tx, saved.filter((a) => a.status === 'confirmed'));
      return saved;
    });
  }

  /** Payment arrived. Also covers a payment proved to be in time after the application had lapsed. */
  async paymentConfirmed(tx: Tx, applicationId: string) {
    const changed = await tx.update(applications).set({ status: 'confirmed' })
      .where(and(eq(applications.id, applicationId), ne(applications.status, 'confirmed'))).returning();
    await this.#announceConfirmed(tx, changed);
  }

  async feeExpired(tx: Tx, applicationId: string) {
    await tx.update(applications).set({ status: 'expired' })
      .where(and(eq(applications.id, applicationId), eq(applications.status, 'payment_pending')));
  }

  #announceConfirmed(tx: Tx, list: Application[]) {
    return emit(tx, ...list.map((a) => ({
      type: 'ApplicationConfirmed', aggregateId: a.id, aggregateVersion: 1, occurredAt: this.#now(),
      data: {
        examId: a.examId, applicationId: a.id, applicationNo: formatNumber(a.number), name: a.name, dob: a.dob, phone: a.phone,
        need: a.need, districts: a.districts, posts: a.posts, submittedAt: a.submittedAt.toISOString(),
        photoKey: a.photoKey, photoVersion: a.photoVersion,
      },
    })));
  }

  /** A few drawn portraits shared by demo applicants, so no real photo is ever used. */
  async demoPhotos(images: Uint8Array[]) {
    return Promise.all(images.map(async (image, i) => { const key = `demo/${i}`; await this.#photos.put(key, image, 'image/png'); return key; }));
  }

  async updatePhoto(applicationId: string, image: Uint8Array) {
    const type = imageType(image);
    if (!type) throw new HttpError(400, 'not_an_image', 'Upload a PNG or JPEG photo');
    // A new key every time: an old card keeps its old photo, and two uploads cannot overwrite each other.
    const key = `${applicationId}/${randomUUID()}`;
    await this.#photos.put(key, image, type);
    return this.#db.transaction(async (tx) => {
      const [a] = await tx.update(applications).set({ photoKey: key, photoVersion: sql`${applications.photoVersion} + 1` })
        .where(eq(applications.id, applicationId)).returning();
      if (!a) throw new HttpError(404, 'not_found', 'Not found');
      await emit(tx, {
        type: 'PhotoUpdated', aggregateId: a.id, aggregateVersion: a.photoVersion, occurredAt: this.#now(),
        data: { examId: a.examId, applicationId: a.id, photoKey: key, photoVersion: a.photoVersion },
      });
      return { photoVersion: a.photoVersion };
    });
  }

  async find(id: string) {
    const [a] = await this.#db.select().from(applications).where(eq(applications.id, id));
    if (!a) throw new HttpError(404, 'not_found', 'Not found');
    const { idHash, number, ...visible } = a;
    return { ...visible, applicationNo: formatNumber(number), photoUrl: a.photoKey ? await this.#photos.link(a.photoKey) : null };
  }

  async login(applicationNo: string, dob: string) {
    const number = parseNumber(applicationNo);
    if (Number.isNaN(number)) return null;
    const [a] = await this.#db.select({ id: applications.id }).from(applications).where(and(eq(applications.number, number), eq(applications.dob, dob)));
    return a?.id ?? null;
  }

  /** Staff listing in pages, for the helpdesk and the scenario runner. */
  list(examId: string, after: number, limit: number) {
    return this.#db.select({ id: applications.id, number: applications.number, status: applications.status, need: applications.need, districts: applications.districts, posts: applications.posts, dob: applications.dob, submittedAt: applications.submittedAt })
      .from(applications).where(and(eq(applications.examId, examId), gt(applications.number, after))).orderBy(applications.number).limit(limit);
  }
}

function imageType(b: Uint8Array) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}
