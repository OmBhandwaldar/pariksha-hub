import { and, count, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { HttpError, ownOrStaff } from '../../shared/auth.ts';
import { isGenuine } from '../../shared/card-token.ts';
import type { Db } from '../../shared/db.ts';
import { cardStatus, issuedCards } from './schema.ts';

const MESSAGES = {
  valid: 'This admit card is valid.',
  replaced: 'This admit card has been replaced by a newer one. Ask for the latest card.',
  withdrawn: 'This admit card is no longer valid. The seat has changed.',
  not_genuine: 'This is not a genuine admit card.',
  not_found: 'This card is not in our records yet. Try again in a minute.',
};

export function cardRoutes(app: Express, db: Db, link: (objectKey: string) => Promise<string>) {
  /** Anyone can check a QR code. The answer never includes anything about the candidate. */
  app.get('/verify/:token', async (req, res) => {
    const token = String(req.params.token);
    res.setHeader('cache-control', 'no-store');
    const status = !isGenuine(token) ? 'not_genuine' as const : await (async () => {
      const [found] = await db.select().from(issuedCards).innerJoin(cardStatus, eq(cardStatus.applicationId, issuedCards.applicationId)).where(eq(issuedCards.token, token));
      if (!found) return 'not_found' as const;
      if (found.issued_cards.version < found.card_status.readyVersion) return 'replaced' as const;
      return found.issued_cards.seatVersion < found.card_status.seatVersion ? 'withdrawn' as const : 'valid' as const;
    })();
    res.json({ status, message: MESSAGES[status] });
  });

  async function stateOf(applicationId: string) {
    const [row] = await db.select().from(cardStatus).leftJoin(issuedCards, and(eq(issuedCards.applicationId, cardStatus.applicationId), eq(issuedCards.version, cardStatus.readyVersion)))
      .where(eq(cardStatus.applicationId, applicationId));
    if (!row || row.card_status.seatVersion === 0) return { status: 'no_seat_yet' as const };
    const { card_status: s, issued_cards: card } = row;
    const current = card !== null && card.seatVersion === s.seatVersion;
    // A new photo leaves the old card usable until its replacement is ready.
    if (current) return { status: s.queuedVersion > s.readyVersion ? 'ready_update_coming' as const : 'ready' as const, version: s.readyVersion, objectKey: card.objectKey };
    return { status: s.queuedVersion > s.readyVersion ? 'being_made' as const : 'waiting' as const };
  }

  app.get('/cards/:applicationId', async (req, res) => {
    const id = String(req.params.applicationId);
    ownOrStaff(req, id, 'helpdesk', 'controller');
    const { objectKey, ...visible } = { objectKey: undefined, ...await stateOf(id) };
    res.json(visible);
  });

  app.get('/cards/:applicationId/download', async (req, res) => {
    const id = String(req.params.applicationId);
    ownOrStaff(req, id);
    const state = await stateOf(id);
    if (!('objectKey' in state)) throw new HttpError(409, 'not_ready', 'Your admit card is not ready yet');
    res.json({ url: await link(state.objectKey!), version: state.version });
  });

  app.get('/exams/:examId/cards/progress', async (req, res) => {
    const [row] = await db.select({ seated: count(), ready: sql<number>`count(*) filter (where ${cardStatus.readyVersion} > 0)` })
      .from(cardStatus).where(eq(cardStatus.examId, String(req.params.examId)));
    res.json({ seated: row!.seated, ready: Number(row!.ready) });
  });
}
