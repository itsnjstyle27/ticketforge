import path from "node:path";
import { config as loadEnv } from "dotenv";

// Test configuration, applied before any application module reads it. The root .env (if present)
// supplies DATABASE_URL_TEST; CI supplies everything through the environment.
loadEnv({ path: path.resolve(import.meta.dirname, "../../../.env"), quiet: true });

const defaults: Record<string, string> = {
  JWT_ACCESS_SECRET: "test-access-secret-0123456789-abcdefghijklmnop",
  TICKET_QR_SECRET: "test-qr-secret-0123456789-abcdefghijklmnopqrstu",
  EMAIL_TOKEN_SECRET: "test-email-secret-0123456789-abcdefghijklmnopq",
  MOCK_PAYMENT_SECRET: "test-mock-payment-secret-0123456789-abcdefghi",
};
for (const [key, value] of Object.entries(defaults)) process.env[key] ||= value;

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? "silent";
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST || "postgresql://ticketforge:ticketforge@127.0.0.1:5432/ticketforge_test";
process.env.DATABASE_DIRECT_URL = process.env.DATABASE_URL; // LISTEN connections must hit the test database too
// Pinned, never derived from CPU count: a 2-core CI runner would otherwise dispatch fewer truly
// concurrent transactions, narrow the race window and produce a false pass.
process.env.DATABASE_POOL_SIZE = "20";
process.env.PAYMENT_PROVIDER = "mock";
process.env.MOCK_WEBHOOK_DELAY_MS = "-1"; // tests deliver webhooks themselves
process.env.REQUIRE_EMAIL_VERIFICATION = "true";
process.env.HOLD_TTL_SECONDS = "480";
process.env.MAX_SEATS_PER_HOLD = "8";
process.env.MAX_ACTIVE_HOLDS_PER_USER = "2";
// Limiter tests set their own expectations; everything else should never trip it.
process.env.RATE_LIMIT_HOLD_PER_MIN = "100000";
process.env.RATE_LIMIT_LOGIN_PER_MIN = "1000";
process.env.EMAIL_PROVIDER = "console";
process.env.TICKET_QR_SECRET_PREVIOUS = "";
