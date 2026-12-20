import type { Context } from '../../shared/service.ts';
import { DepartmentAlerts } from './departments.ts';
import { Notifications } from './domain.ts';
import { httpDepartment, httpVendor, redisPace } from './vendor.ts';

/** Under the SMS vendor's 100 a second, with room for messages that bunch up after a stall. See workers/messages.ts. */
const PER_SECOND = { sms: Number(process.env.SMS_PER_SECOND ?? 90), whatsapp: Number(process.env.WHATSAPP_PER_SECOND ?? 800) };

export const build = (ctx: Context) => ({
  notifications: new Notifications(ctx.db, httpVendor, redisPace(ctx.redis, PER_SECOND), ctx.clock.now),
  departments: new DepartmentAlerts(ctx.db, httpDepartment, ctx.clock.now),
});
