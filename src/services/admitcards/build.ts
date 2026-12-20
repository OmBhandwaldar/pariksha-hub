import type { Context } from '../../shared/service.ts';
import { putObject } from '../../shared/storage.ts';
import { AdmitCards } from './domain.ts';
import { renderCard } from './pdf.ts';

export const build = (ctx: Context) =>
  new AdmitCards(ctx.db, { render: renderCard, store: (key, pdf) => putObject('cards', key, pdf, 'application/pdf') }, ctx.clock.now);
