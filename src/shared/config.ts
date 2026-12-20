/** All settings come from the environment; the defaults match docker-compose for local use. */
const env = (key: string, fallback: string) => process.env[key] ?? fallback;

export const config = {
  pgHost: env('PG_HOST', 'localhost'),
  pgLookupHost: env('PG_LOOKUP_HOST', 'localhost'),
  pgPort: Number(env('PG_PORT', '5432')),
  pgLookupPort: Number(env('PG_LOOKUP_PORT', '5432')),
  pgAdminUser: env('PG_ADMIN_USER', 'postgres'),
  pgAdminPassword: env('PG_ADMIN_PASSWORD', 'demo-only-postgres'),
  /** Each service logs in as its own database user, with a password derived from this. */
  servicePassword: env('SERVICE_DB_PASSWORD', 'demo-only-service'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  rabbitUrl: env('RABBIT_URL', 'amqp://pariksha:demo-only-rabbit@localhost:5672'),
  s3Endpoint: env('S3_ENDPOINT', 'http://localhost:8333'),
  /** The address a browser can reach, used only when signing download links. */
  s3PublicEndpoint: env('S3_PUBLIC_ENDPOINT', 'http://localhost:8333'),
  s3Key: env('S3_KEY', 'pariksha'),
  s3Secret: env('S3_SECRET', 'demo-only-s3-secret'),
  jwtSecret: env('JWT_SECRET', 'demo-only-jwt-secret-change-me'),
  idHashSecret: env('ID_HASH_SECRET', 'demo-only-id-hash-secret'),
  cardSecret: env('CARD_SECRET', 'demo-only-card-secret'),
  /** The address printed in QR codes. */
  publicUrl: env('PUBLIC_URL', 'http://localhost:8080'),
  /** Where the simulated hub finds the platform. */
  internalUrl: env('INTERNAL_URL', 'http://web'),
  gatewayUrl: env('GATEWAY_URL', 'http://localhost:8080/sim/gateway'),
  gatewayCallbackUrl: env('GATEWAY_CALLBACK_URL', 'http://payments:3000/gateway/callback'),
  gatewaySecret: env('GATEWAY_SECRET', 'demo-only-gateway-secret'),
  vendorSecret: env('VENDOR_SECRET', 'demo-only-vendor-secret'),
  vendorUrl: (channel: 'sms' | 'whatsapp') => env(`${channel.toUpperCase()}_URL`, `http://sim-${channel}:3000`),
  receiptUrl: env('RECEIPT_URL', 'http://notifications:3000/vendors/receipts'),
  departmentUrl: env('DEPARTMENT_URL', 'http://sim-department:3000'),
  /** Each department's own secret is derived from this one. */
  departmentSecret: env('DEPARTMENT_SECRET', 'demo-only-department-secret'),
  port: Number(env('PORT', '3000')),
  logLevel: env('LOG_LEVEL', 'info'),
};

export const SERVICES = [
  'applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup',
] as const;
export type ServiceName = (typeof SERVICES)[number];
