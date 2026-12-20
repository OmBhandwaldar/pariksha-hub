import { defineConfig } from 'drizzle-kit';

// Usage: SERVICE=payments npx drizzle-kit generate --name add_orders
const service = process.env.SERVICE;
if (!service) throw new Error('set SERVICE to the service whose schema changed');
export default defineConfig({
  dialect: 'postgresql',
  schema: `./src/services/${service}/schema.ts`,
  out: `./src/services/${service}/migrations`,
});
