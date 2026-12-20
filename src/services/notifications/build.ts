import type { Context } from '../../shared/service.ts';
import { DepartmentAlerts } from './departments.ts';
import { Notifications } from './domain.ts';
import { httpDepartment, httpVendor, redisPace } from './vendor.ts';

/** A little under the SMS vendor's 100 a second, so small timing differences never trip its limit. */
const PER_SECOND = { sms: Number(process.env.SMS_PER_SECOND ?? 95), whatsapp: Number(process.env.WHATSAPP_PER_SECOND ?? 800) };

export const build = (ctx: Context) => ({
  notifications: new Notifications(ctx.db, httpVendor, redisPace(ctx.redis, PER_SECOND), ctx.clock.now),
  departments: new DepartmentAlerts(ctx.db, httpDepartment, ctx.clock.now),
});
